"""
Skrip Inferensi Otomatis untuk GitHub Actions (Langkah 5 & 6 pada diagram):
  1. Tarik data baru (is_predicted = false) dari tabel Supabase `sensor_data`
  2. Muat `ml/model.pkl` (hasil training Google Colab)
  3. Jalankan prediksi status (NORMAL / WASPADA / BAHAYA) + confidence
  4. HTTP POST hasil ke tabel Supabase `predictions` (upsert idempoten)
  5. Tandai `sensor_data.is_predicted = true`
  6. Sinkronkan metadata model ke `model_registry` (opsional)

Mendukung kunci Supabase baru (`sb_secret_...` / `sb_publishable_...`)
maupun legacy JWT (`eyJ...`).
"""

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

import joblib
import pandas as pd
import requests

DEFAULT_FEATURES = ["distance_cm", "temperature_c", "humidity_pct"]


def clean_url(url: str) -> str:
    return url.strip().rstrip("/")


def supabase_headers(api_key: str, *, with_json: bool = False, prefer: str | None = None) -> dict[str, str]:
    key = api_key.strip()
    headers = {"apikey": key}
    # Kunci baru sb_secret_ / sb_publishable_ bukan JWT -> HANYA header apikey
    if key.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {key}"
    if with_json:
        headers["Content-Type"] = "application/json"
    if prefer:
        headers["Prefer"] = prefer
    return headers


def load_model_and_metadata(model_path: Path, metadata_path: Path) -> tuple[Any, dict[str, Any]]:
    if not model_path.exists():
        raise FileNotFoundError(f"Model file tidak ditemukan: {model_path}")
    model = joblib.load(model_path)

    metadata: dict[str, Any] = {
        "model_version": os.getenv("MODEL_VERSION", "v1.0-baseline"),
        "algorithm": type(model).__name__,
        "features": DEFAULT_FEATURES,
    }
    if metadata_path.exists():
        try:
            loaded = json.loads(metadata_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                metadata.update(loaded)
        except json.JSONDecodeError as exc:
            print(f"[WARN] Metadata JSON tidak valid ({exc}), pakai default.")

    return model, metadata


def build_feature_frame(rows: list[dict[str, Any]], features: list[str]) -> pd.DataFrame:
    df = pd.DataFrame(rows)
    for col in features:
        if col not in df.columns:
            df[col] = pd.NA
        df[col] = pd.to_numeric(df[col], errors="coerce")
    return df[features]


def run_predictions(
    rows: list[dict[str, Any]], model: Any, metadata: dict[str, Any]
) -> list[dict[str, Any]]:
    features = metadata.get("features") or DEFAULT_FEATURES
    model_version = metadata.get("model_version", "v1.0")
    X = build_feature_frame(rows, features)

    preds = model.predict(X)
    has_proba = hasattr(model, "predict_proba")
    probas = model.predict_proba(X) if has_proba else None
    classes = [str(c) for c in getattr(model, "classes_", [])]

    output: list[dict[str, Any]] = []
    for idx, row in enumerate(rows):
        label = str(preds[idx])
        prob_map: dict[str, float] = {}
        confidence = 1.0

        if probas is not None and len(classes) == probas.shape[1]:
            prob_map = {
                cls: round(float(probas[idx][j]), 4)
                for j, cls in enumerate(classes)
            }
            confidence = round(float(max(probas[idx])), 4)

        output.append(
            {
                "sensor_data_id": int(row["id"]),
                "device_id": row.get("device_id") or "esp32-lab-01",
                "predicted_label": label,
                "confidence": confidence,
                "probabilities": prob_map,
                "model_version": model_version,
                "source": "github-actions",
            }
        )
    return output


def fetch_unpredicted_rows(url: str, key: str, limit: int) -> list[dict[str, Any]]:
    endpoint = f"{url}/rest/v1/sensor_data"
    params = {
        "is_predicted": "eq.false",
        "order": "created_at.asc",
        "limit": str(limit),
        "select": "id,device_id,distance_cm,distance_valid,temperature_c,humidity_pct,created_at",
    }
    resp = requests.get(endpoint, headers=supabase_headers(key), params=params, timeout=30)
    if resp.status_code != 200:
        raise RuntimeError(f"GET sensor_data gagal ({resp.status_code}): {resp.text}")
    return resp.json()


def upsert_predictions(url: str, key: str, payloads: list[dict[str, Any]]) -> None:
    endpoint = f"{url}/rest/v1/predictions"
    params = {"on_conflict": "sensor_data_id"}
    headers = supabase_headers(
        key,
        with_json=True,
        prefer="resolution=merge-duplicates,return=minimal",
    )
    resp = requests.post(endpoint, headers=headers, params=params, json=payloads, timeout=30)
    if resp.status_code not in (200, 201, 204):
        raise RuntimeError(f"POST predictions gagal ({resp.status_code}): {resp.text}")


def mark_rows_predicted(url: str, key: str, ids: list[int]) -> None:
    if not ids:
        return
    # Update per chunk 100 id agar URL tidak terlalu panjang
    endpoint = f"{url}/rest/v1/sensor_data"
    headers = supabase_headers(key, with_json=True, prefer="return=minimal")
    for i in range(0, len(ids), 100):
        chunk = ids[i : i + 100]
        id_filter = f"in.({','.join(str(x) for x in chunk)})"
        resp = requests.patch(
            endpoint,
            headers=headers,
            params={"id": id_filter},
            json={"is_predicted": True},
            timeout=30,
        )
        if resp.status_code not in (200, 204):
            raise RuntimeError(f"PATCH sensor_data gagal ({resp.status_code}): {resp.text}")


def sync_model_registry(url: str, key: str, metadata: dict[str, Any]) -> None:
    version = metadata.get("model_version")
    if not version:
        return
    endpoint = f"{url}/rest/v1/model_registry"
    headers = supabase_headers(
        key,
        with_json=True,
        prefer="resolution=merge-duplicates,return=minimal",
    )
    body = {
        "model_version": version,
        "algorithm": metadata.get("algorithm", "RandomForestClassifier"),
        "accuracy": metadata.get("accuracy"),
        "f1_macro": metadata.get("f1_macro"),
        "sample_count": metadata.get("sample_count"),
        "notes": metadata.get("notes"),
    }
    if metadata.get("trained_at"):
        body["trained_at"] = metadata["trained_at"]

    resp = requests.post(
        endpoint,
        headers=headers,
        params={"on_conflict": "model_version"},
        json=body,
        timeout=30,
    )
    if resp.status_code not in (200, 201, 204):
        print(f"[WARN] Gagal sync model_registry ({resp.status_code}): {resp.text}")
    else:
        print(f"[OK] Metadata model '{version}' tersinkron ke model_registry.")


def main() -> int:
    parser = argparse.ArgumentParser(description="ESP32 Supabase ML Inference")
    parser.add_argument("--model", default="ml/model.pkl", help="Path ke file model .pkl")
    parser.add_argument("--metadata", default="ml/model_metadata.json", help="Path ke metadata JSON")
    parser.add_argument("--limit", type=int, default=int(os.getenv("BATCH_LIMIT", "200")))
    parser.add_argument("--dry-run", action="store_true", help="Jalankan prediksi tanpa kirim ke Supabase")
    parser.add_argument("--sample-json", help="File JSON data contoh untuk pengujian dry-run")
    args = parser.parse_args()

    model, metadata = load_model_and_metadata(Path(args.model), Path(args.metadata))
    print(f"[INFO] Model dimuat: {metadata.get('model_version')} ({args.model})")

    if args.dry_run:
        if args.sample_json:
            rows = json.loads(Path(args.sample_json).read_text(encoding="utf-8"))
        else:
            rows = [
                {"id": 1, "device_id": "esp32-lab-01", "distance_cm": 115.0, "temperature_c": 27.5, "humidity_pct": 58.0},
                {"id": 2, "device_id": "esp32-lab-01", "distance_cm": 32.0,  "temperature_c": 31.4, "humidity_pct": 76.0},
                {"id": 3, "device_id": "esp32-lab-01", "distance_cm": 16.5,  "temperature_c": 34.1, "humidity_pct": 84.0},
                {"id": 4, "device_id": "esp32-lab-01", "distance_cm": None,  "temperature_c": 28.0, "humidity_pct": 62.0},
            ]
        preds = run_predictions(rows, model, metadata)
        print(json.dumps(preds, indent=2))
        return 0

    supa_url = clean_url(os.getenv("SUPABASE_URL", ""))
    supa_key = os.getenv("SUPABASE_KEY", "").strip()

    if not supa_url or not supa_key:
        print("[ERROR] Set env SUPABASE_URL dan SUPABASE_KEY (di GitHub Secrets).", file=sys.stderr)
        return 1

    sync_model_registry(supa_url, supa_key, metadata)

    rows = fetch_unpredicted_rows(supa_url, supa_key, args.limit)
    print(f"[INFO] Ditemukan {len(rows)} baris sensor_data baru (is_predicted=false).")

    if not rows:
        print("[OK] Tidak ada data baru untuk diprediksi.")
        return 0

    preds = run_predictions(rows, model, metadata)
    upsert_predictions(supa_url, supa_key, preds)
    mark_rows_predicted(supa_url, supa_key, [int(r["id"]) for r in rows])

    # Ringkasan log GitHub Actions
    counts: dict[str, int] = {}
    for p in preds:
        counts[p["predicted_label"]] = counts.get(p["predicted_label"], 0) + 1
    print(f"[OK] {len(preds)} prediksi tersimpan ke tabel predictions. Ringkasan: {counts}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

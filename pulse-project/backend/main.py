import math
import re
from pathlib import Path

import pandas as pd
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

import analysis

app = FastAPI(title="hr-ana API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

from pitch_router import router as pitch_router
app.include_router(pitch_router)

DATA_DIR = Path(__file__).parent / "data"   # 1秒に変換した結果（.parquet）の置き場
DATA_DIR.mkdir(exist_ok=True)


def clean(obj):
    """NaN/inf を None にする（JSONにできないため）"""
    if isinstance(obj, float):
        return None if math.isnan(obj) or math.isinf(obj) else obj
    if isinstance(obj, dict):
        return {k: clean(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [clean(v) for v in obj]
    return obj


def df_records(df: pd.DataFrame) -> list[dict]:
    return clean(df.astype(object).to_dict(orient="records"))


def path_of(file_id: str) -> Path:
    if not re.fullmatch(r"[\w\-.]+", file_id):
        raise HTTPException(400, "file_id が不正です")
    p = DATA_DIR / f"{file_id}.parquet"
    if not p.exists():
        raise HTTPException(404, f"{file_id} は未アップロードです")
    return p


@app.get("/api/test")
def read_data():
    return {"data": [{"answer": 42, "message": "接続成功！"}]}


@app.post("/api/upload")
async def upload(file: UploadFile = File(...), speed_unit: str = Form("auto")):
    """CSVを1回だけ読み、1秒ごとのデータに変換して保存する（以後の解析はこの保存データを使う）"""
    file_id = Path(file.filename).stem
    try:
        s, unit = analysis.load(file.file, speed_unit)
    except KeyError as e:
        raise HTTPException(400, f"必要な列がありません: {e}")
    s.to_parquet(DATA_DIR / f"{file_id}.parquet")
    return clean({
        "file_id": file_id,
        "seconds": len(s),
        "duration_min": round(len(s) / 60, 1),
        "speed_unit": unit,
        "hr_valid_ratio": round(float(s["hr"].notna().mean()), 3),
    })


@app.get("/api/files")
def files():
    return {"files": sorted(p.stem for p in DATA_DIR.glob("*.parquet"))}


@app.get("/api/analyze")
def analyze(file_id: str, window: int = 5, min_fill: float = 0.9):
    """窓（分）ごとの表と、①〜③の k1, k2, R² を返す。min_fill 未満の短い窓は除外"""
    s = pd.read_parquet(path_of(file_id))
    r = analysis.analyze(s, window, min_fill)
    return {"file_id": file_id, "window_min": window, "min_fill": min_fill,
            "models": clean(r["models"]), "windows": df_records(r["windows"])}

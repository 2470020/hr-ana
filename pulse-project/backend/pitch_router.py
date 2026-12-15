from fastapi import APIRouter, UploadFile, File, HTTPException
import pandas as pd
import numpy as np
import io
import re

router = APIRouter(prefix="/api/pitch", tags=["pitch"])


def _find_col(columns: list[str], patterns: list[str]) -> str | None:
    """カラム名の揺らぎを吸収してマッチする列を探す"""
    for pat in patterns:
        for col in columns:
            if re.search(pat, col, re.IGNORECASE):
                return col
    return None


def _read_gps_csv(raw_bytes: bytes) -> pd.DataFrame:
    """メタデータ行が先頭にあるGPS出力CSVにも対応して読み込む"""
    text = raw_bytes.decode("utf-8-sig", errors="replace")
    lines = text.splitlines()

    header_idx = 0
    for i, line in enumerate(lines[:30]):
        low = line.lower()
        if ("lat" in low and "lon" in low) or ("speed" in low and "time" in low) or ("velocity" in low):
            header_idx = i
            break

    df = pd.read_csv(io.StringIO("\n".join(lines[header_idx:])))
    df.columns = [str(c).strip() for c in df.columns]
    return df


def _parse_seconds(series: pd.Series, col_name: str = "") -> np.ndarray:
    """Excelシリアル値・数値秒・HH:MM:SS・タイムスタンプ文字列を0始まりの経過秒に変換"""
    if pd.api.types.is_numeric_dtype(series):
        vals = pd.to_numeric(series, errors="coerce").to_numpy(dtype=float)
        if np.isfinite(vals).sum() > 10:
            vmin, vmax = np.nanmin(vals), np.nanmax(vals)
            span = vmax - vmin
            if span > 0:
                # Excelシリアル日付（値が20000〜80000程度、かつ差分が1日未満など）は 86400倍して秒に変換
                if "excel" in col_name.lower() or (20000 < vmin < 80000 and span < 2.0):
                    return (vals - vmin) * 86400.0
                return vals - vmin

    td = pd.to_timedelta(series.astype(str), errors="coerce")
    if td.notna().mean() > 0.5:
        secs = td.dt.total_seconds().to_numpy(dtype=float)
        if np.nanmax(secs) > np.nanmin(secs):
            return secs - np.nanmin(secs)

    dt = pd.to_datetime(series, errors="coerce")
    if dt.notna().mean() > 0.5:
        secs = (dt - dt.min()).dt.total_seconds().to_numpy(dtype=float)
        if np.nanmax(secs) > np.nanmin(secs):
            return secs

    return np.arange(len(series), dtype=float) * 0.1


def _latlon_to_pitch_xy(lat: np.ndarray, lon: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """緯度経度をメートル変換し、PCAで自動水平回転して 105m x 68m ピッチ座標へ正規化"""
    lat0 = np.nanmedian(lat)
    lon0 = np.nanmedian(lon)

    # 局所平面近似（メートル）
    y_m = (lat - lat0) * 111320.0
    x_m = (lon - lon0) * 111320.0 * np.cos(np.radians(lat0))

    valid = np.isfinite(x_m) & np.isfinite(y_m)
    if valid.sum() < 10:
        return np.full_like(x_m, 52.5), np.full_like(y_m, 34.0)

    # 外れ値除外した範囲でPCA主軸（ピッチの長辺方向）を算出
    vx, vy = x_m[valid], y_m[valid]
    x_lo, x_hi = np.percentile(vx, [2, 98])
    y_lo, y_hi = np.percentile(vy, [2, 98])
    core = (vx >= x_lo) & (vx <= x_hi) & (vy >= y_lo) & (vy <= y_hi)

    coords_core = np.column_stack([vx[core] - np.mean(vx[core]), vy[core] - np.mean(vy[core])])
    cov = np.cov(coords_core, rowvar=False)
    _, eigvecs = np.linalg.eigh(cov)
    major = eigvecs[:, 1]  # 長辺（X軸）
    minor = eigvecs[:, 0]  # 短辺（Y軸）

    coords_all = np.column_stack([x_m - np.mean(vx[core]), y_m - np.mean(vy[core])])
    rot_x = coords_all @ major
    rot_y = coords_all @ minor

    # 1〜99パーセンタイルをピッチ内に収める（異常GPS飛びで潰れるのを防止）
    rx_min, rx_max = np.nanpercentile(rot_x, [1, 99])
    ry_min, ry_max = np.nanpercentile(rot_y, [1, 99])
    rx_span = max(rx_max - rx_min, 1.0)
    ry_span = max(ry_max - ry_min, 1.0)

    pitch_x = np.clip((rot_x - rx_min) / rx_span * 99.0 + 3.0, 0.0, 105.0)
    pitch_y = np.clip((rot_y - ry_min) / ry_span * 62.0 + 3.0, 0.0, 68.0)
    return pitch_x, pitch_y


@router.post("/upload")
async def upload_raw_for_pitch(
    file: UploadFile = File(...),
    sprint_threshold_kmh: float = 20.0,
):
    try:
        raw_bytes = await file.read()
        df = _read_gps_csv(raw_bytes)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"CSVの読み込みに失敗しました: {e}")

    cols = list(df.columns)
    col_time = _find_col(cols, [r"^seconds$", r"^time$", r"timestamp", r"elapsed"])
    col_lat = _find_col(cols, [r"^lat$", r"latitude", r"\blat\b"])
    col_lon = _find_col(cols, [r"^lon$", r"^lng$", r"longitude", r"\blon\b", r"\blng\b"])
    col_speed = _find_col(cols, [r"^speed$", r"^velocity$", r"speed", r"velocity", r"\bvel\b"])
    col_hr = _find_col(cols, [r"heart\s*rate", r"^hr$", r"\bhr\b", r"bpm"])

    if not col_lat or not col_lon:
        raise HTTPException(
            status_code=400,
            detail=f"緯度・経度列が見つかりません。検出された列: {cols[:15]}",
        )

    # 経過秒の算出
    t_sec = (
        _parse_seconds(df[col_time], col_time)
        if col_time
        else np.arange(len(df), dtype=float) * 0.1
    )

    lat = pd.to_numeric(df[col_lat], errors="coerce").to_numpy(dtype=float)
    lon = pd.to_numeric(df[col_lon], errors="coerce").to_numpy(dtype=float)

    # 速度の単位自動判定（最大値が14未満なら m/s とみなして km/h へ変換）
    if col_speed:
        spd_raw = pd.to_numeric(df[col_speed], errors="coerce").fillna(0.0).to_numpy(dtype=float)
        spd_kmh = spd_raw * 3.6 if np.nanpercentile(spd_raw, 99) < 14.0 else spd_raw
    else:
        spd_kmh = np.zeros(len(df), dtype=float)

    # 心拍数：未計測の 0 以下は NaN 扱いにする
    if col_hr:
        hr = pd.to_numeric(df[col_hr], errors="coerce").to_numpy(dtype=float)
        hr = np.where(hr <= 0, np.nan, hr)
    else:
        hr = np.full(len(df), np.nan)

    hr = (
        pd.to_numeric(df[col_hr], errors="coerce").to_numpy(dtype=float)
        if col_hr
        else np.full(len(df), np.nan)
    )

    # 緯度経度0（GPS未捕捉）と時刻のNaNを除外
    valid_gps = (
        np.isfinite(t_sec)
        & np.isfinite(lat)
        & np.isfinite(lon)
        & (np.abs(lat) > 0.1)
        & (np.abs(lon) > 0.1)
    )

    if valid_gps.sum() < 10:
        raise HTTPException(status_code=400, detail="有効なGPS座標データが不足しています。")

    pitch_x, pitch_y = _latlon_to_pitch_xy(lat[valid_gps], lon[valid_gps])

    work = pd.DataFrame({
        "sec": np.floor(t_sec[valid_gps]).astype(int),
        "x": pitch_x,
        "y": pitch_y,
        "speed_kmh": spd_kmh[valid_gps],
        "hr": hr[valid_gps],
    })

    # 1秒間隔（1Hz）に集約して軽量化
    agg = work.groupby("sec", as_index=False).agg(
        x=("x", "mean"),
        y=("y", "mean"),
        speed_kmh=("speed_kmh", "mean"),
        hr=("hr", "mean"),
    ).sort_values("sec")

    # 0秒始まりに揃える
    agg["t"] = agg["sec"] - int(agg["sec"].min())
    agg["hr"] = agg["hr"].interpolate(limit=5).round(1)

    # スプリント区間（連続2秒以上 threshold 以上）を矢印ベクトルとして抽出
    sprints = []
    is_sprint = agg["speed_kmh"].to_numpy() >= sprint_threshold_kmh
    rows = agg.to_dict("records")
    i = 0
    while i < len(rows):
        if is_sprint[i]:
            start = i
            while i < len(rows) and is_sprint[i]:
                i += 1
            end = i - 1
            if end - start >= 1:
                seg = rows[start : end + 1]
                sprints.append({
                    "t_start": int(seg[0]["t"]),
                    "t_end": int(seg[-1]["t"]),
                    "x1": round(float(seg[0]["x"]), 2),
                    "y1": round(float(seg[0]["y"]), 2),
                    "x2": round(float(seg[-1]["x"]), 2),
                    "y2": round(float(seg[-1]["y"]), 2),
                    "max_speed": round(max(r["speed_kmh"] for r in seg), 1),
                    "avg_hr": round(
                        float(np.nanmean([r["hr"] for r in seg if pd.notna(r["hr"])]))
                        if any(pd.notna(r["hr"]) for r in seg)
                        else 0.0,
                        1,
                    ),
                })
        else:
            i += 1

    # 15分刻みサマリー（個人フィードバックシート連携用）
    agg["bin15"] = (agg["t"] // 900) * 15
    intervals_15m = []
    for b, grp in agg.groupby("bin15"):
        dist_m = float((grp["speed_kmh"] / 3.6).sum())
        hsr_m = float((grp.loc[grp["speed_kmh"] >= 14.0, "speed_kmh"] / 3.6).sum())
        intervals_15m.append({
            "label": f"{int(b)}-{int(b) + 15}分",
            "distance_m": round(dist_m, 1),
            "hsr_m": round(hsr_m, 1),
            "max_speed_kmh": round(float(grp["speed_kmh"].max()), 1),
            "avg_hr": round(float(grp["hr"].mean()), 1) if grp["hr"].notna().any() else None,
        })

    points = [
        {
            "t": int(r["t"]),
            "x": round(float(r["x"]), 2),
            "y": round(float(r["y"]), 2),
            "speed_kmh": round(float(r["speed_kmh"]), 1),
            "hr": None if pd.isna(r["hr"]) else round(float(r["hr"]), 1),
        }
        for r in rows
    ]

    return {
        "filename": file.filename,
        "duration_sec": int(agg["t"].max()) if len(agg) else 0,
        "detected_columns": {
            "time": col_time,
            "lat": col_lat,
            "lon": col_lon,
            "speed": col_speed,
            "hr": col_hr,
        },
        "points": points,
        "sprints": sprints,
        "intervals_15m": intervals_15m,
    }
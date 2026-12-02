"""hr_accel_line.py / hr_window_bouts.py のロジックを API 用に整理したもの（matplotlib なし・ファイル出力なし）"""
from __future__ import annotations

import numpy as np
import pandas as pd

EXCEL_ORIGIN = pd.Timestamp("1899-12-30")
A_ON = 0.5          # m/s²。加速度がこれ以上 = 加速中、−これ以下 = 減速中
MIN_BOUT_SEC = 1    # これより短い加速・減速は数えない
HR_EDGE_SEC = 5     # 出発・終点の心拍は、区間の最初・最後の5秒の平均

MODELS = {
    "①時間だけ": ("x1_時間_秒", "x2_時間_秒"),
    "②変化量だけ": ("x1_変化量_m/s", "x2_変化量_m/s"),
    "③時間×変化量": ("x1_時間x変化量", "x2_時間x変化量"),
}


def load(source, speed_unit: str = "auto") -> tuple[pd.DataFrame, str]:
    """RAW CSV を読み、1秒ごとの 心拍数・速度(m/s)・加速度(m/s²) にする。(表, 判定した速度単位) を返す"""
    df = pd.read_csv(source, skipinitialspace=True)
    df.columns = [c.strip() for c in df.columns]
    t = EXCEL_ORIGIN + pd.to_timedelta(df["Excel Timestamp"].astype(float), unit="D")
    d = pd.DataFrame({
        "speed": pd.to_numeric(df["Speed"], errors="coerce").to_numpy(),
        "hr": pd.to_numeric(df["Heart Rate"], errors="coerce").to_numpy(),
    }, index=pd.DatetimeIndex(t.to_numpy()).astype("datetime64[ns]")).sort_index()
    d.loc[d["hr"] <= 0, "hr"] = np.nan  # 0 は未計測

    if speed_unit == "auto":
        speed_unit = "kmh" if np.nanpercentile(d["speed"], 99.5) > 12 else "ms"
    if speed_unit == "kmh":
        d["speed"] = d["speed"] / 3.6

    s = d.resample("1s").mean()
    s["speed"] = s["speed"].interpolate(limit=3).rolling(3, center=True, min_periods=1).mean()
    s["acc"] = s["speed"].diff().rolling(3, center=True, min_periods=1).mean()
    return s, speed_unit


def find_bouts(s: pd.DataFrame) -> pd.DataFrame:
    acc = s["acc"].to_numpy()
    v = s["speed"].to_numpy()
    rows = []
    for kind, mask in (("加速", acc >= A_ON), ("減速", acc <= -A_ON)):
        m = np.r_[False, mask, False].astype(int)
        starts = np.flatnonzero(np.diff(m) == 1)
        ends = np.flatnonzero(np.diff(m) == -1)
        for a, b in zip(starts, ends):
            d = b - a
            if d < MIN_BOUT_SEC:
                continue
            v0 = v[a - 1] if a > 0 else v[a]
            v1 = v[b - 1]
            dv = abs(v1 - v0)
            if np.isnan(dv):
                continue
            rows.append({"t": s.index[a], "種類": kind, "時間_秒": d, "変化量_m/s": dv})
    return pd.DataFrame(rows, columns=["t", "種類", "時間_秒", "変化量_m/s"])


def window_table(s: pd.DataFrame, bouts: pd.DataFrame, minutes: int, min_fill: float = 0.9) -> pd.DataFrame:
    """min_fill: 窓の長さに対する実データ秒数の下限（0.9 = 90%未満の窓は除外。0 で従来どおり）"""
    t0 = s.index[0]
    rel_min = (s.index - t0).total_seconds() / 60
    b_min = (bouts["t"] - t0).dt.total_seconds() / 60 if len(bouts) else pd.Series(dtype=float)
    need = max(2 * HR_EDGE_SEC, int(min_fill * minutes * 60))
    rows = []
    for start in range(0, int(np.ceil(rel_min.max() / minutes)) * minutes, minutes):
        w = s[(rel_min >= start) & (rel_min < start + minutes)]
        if len(w) < need:
            continue
        bw = bouts[(b_min >= start) & (b_min < start + minutes)]
        row = {"区間": f"{start}-{start + minutes}分", "秒数": len(w)}
        for kind, x in (("加速", "x1"), ("減速", "x2")):
            k = bw[bw["種類"] == kind]
            row[f"{x}_回数"] = len(k)
            row[f"{x}_時間_秒"] = float(k["時間_秒"].sum())
            row[f"{x}_変化量_m/s"] = float(k["変化量_m/s"].sum())
            row[f"{x}_時間x変化量"] = float((k["時間_秒"] * k["変化量_m/s"]).sum())
        row["出発心拍_bpm"] = float(w["hr"].iloc[:HR_EDGE_SEC].mean())
        row["終点心拍_bpm"] = float(w["hr"].iloc[-HR_EDGE_SEC:].mean())
        row["心拍の変化_bpm"] = row["終点心拍_bpm"] - row["出発心拍_bpm"]
        rows.append(row)
    return pd.DataFrame(rows)


def fit(tab: pd.DataFrame, c1: str, c2: str):
    if tab.empty:
        return np.nan, np.nan, np.nan
    d = tab.dropna(subset=["心拍の変化_bpm"])
    if len(d) < 2:
        return np.nan, np.nan, np.nan
    X, y = d[[c1, c2]].to_numpy(), d["心拍の変化_bpm"].to_numpy()
    (k1, k2), *_ = np.linalg.lstsq(X, y, rcond=None)
    ss_tot = ((y - y.mean()) ** 2).sum()
    r2 = 1 - ((y - X @ np.array([k1, k2])) ** 2).sum() / ss_tot if ss_tot > 0 else np.nan
    return float(k1), float(k2), float(r2)


def analyze(s: pd.DataFrame, minutes: int, min_fill: float = 0.9) -> dict:
    bouts = find_bouts(s)
    tab = window_table(s, bouts, minutes, min_fill)
    models = {}
    for name, (c1, c2) in MODELS.items():
        k1, k2, r2 = fit(tab, c1, c2)
        models[name] = {"k1": k1, "k2": k2, "r2": r2}
        if not np.isnan(k1):
            pred = tab["出発心拍_bpm"] + k1 * tab[c1] + k2 * tab[c2]
            tab[f"{name}_式による終点心拍"] = pred
            tab[f"{name}_残差"] = tab["終点心拍_bpm"] - pred
    return {"windows": tab, "models": models}

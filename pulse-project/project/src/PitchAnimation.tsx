import React, { useEffect, useRef, useState } from "react";

interface PitchPoint {
  t: number;
  x: number; // 0..105 m
  y: number; // 0..68 m
  speed_kmh: number;
  hr: number | null;
}

interface SprintVector {
  t_start: number;
  t_end: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  max_speed: number;
  avg_hr: number;
}

interface Interval15m {
  label: string;
  distance_m: number;
  hsr_m: number;
  max_speed_kmh: number;
  avg_hr: number | null;
}

interface PitchData {
  filename: string;
  duration_sec: number;
  detected_columns?: Record<string, string | null>;
  points: PitchPoint[];
  sprints: SprintVector[];
  intervals_15m: Interval15m[];
}

const API_BASE = "http://localhost:8000";

function getHrZone(hr: number | null): { label: string; color: string } {
  if (hr === null || hr <= 0) return { label: "N/A", color: "#94a3b8" };
  if (hr < 120) return { label: "Zone 1 (回復)", color: "#38bdf8" };
  if (hr < 150) return { label: "Zone 2 (有酸素)", color: "#4ade80" };
  if (hr < 175) return { label: "Zone 3 (高強度)", color: "#fbbf24" };
  return { label: "Zone 4 (最大域)", color: "#f43f5e" };
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** サーバー未接続でも即座にアニメーションを試せるデモデータ生成 */
function createDemoData(): PitchData {
  const points: PitchPoint[] = [];
  const sprints: SprintVector[] = [];
  let x = 35;
  let y = 34;
  let hr = 115;

  for (let t = 0; t <= 900; t++) {
    const burst = t % 95 >= 15 && t % 95 <= 22;
    const attackDir = Math.floor(t / 95) % 2 === 0 ? 1 : -1;
    const speed = burst ? 22 + Math.sin(t) * 3 : 6 + Math.sin(t * 0.2) * 3.5;
    const vx = burst ? attackDir * (speed / 3.6) * 0.9 : Math.sin(t * 0.07) * 2.2;
    const vy = Math.cos(t * 0.09) * 2.0;

    x = Math.max(4, Math.min(101, x + vx));
    y = Math.max(4, Math.min(64, y + vy));

    const targetHr = burst ? 186 : speed > 8 ? 152 : 122;
    hr = hr + (targetHr - hr) * 0.08;

    points.push({
      t,
      x: Number(x.toFixed(2)),
      y: Number(y.toFixed(2)),
      speed_kmh: Number(speed.toFixed(1)),
      hr: Number(hr.toFixed(1)),
    });
  }

  for (let i = 0; i < points.length; i++) {
    if (points[i].speed_kmh >= 20) {
      const start = i;
      while (i < points.length && points[i].speed_kmh >= 20) i++;
      const end = i - 1;
      if (end - start >= 2) {
        sprints.push({
          t_start: points[start].t,
          t_end: points[end].t,
          x1: points[start].x,
          y1: points[start].y,
          x2: points[end].x,
          y2: points[end].y,
          max_speed: Math.max(...points.slice(start, end + 1).map((p) => p.speed_kmh)),
          avg_hr: Number(
            (
              points.slice(start, end + 1).reduce((a, b) => a + (b.hr ?? 0), 0) /
              (end - start + 1)
            ).toFixed(1)
          ),
        });
      }
    }
  }

  return {
    filename: "Demo_Player_A (15分サンプル)",
    duration_sec: 900,
    points,
    sprints,
    intervals_15m: [
      { label: "0-15分", distance_m: 1842.5, hsr_m: 412.0, max_speed_kmh: 25.0, avg_hr: 146.2 },
    ],
  };
}

export const PitchAnimation: React.FC = () => {
  const [data, setData] = useState<PitchData>(() => createDemoData());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(true);
  const [playbackRate, setPlaybackRate] = useState(10);
  const [showSprints, setShowSprints] = useState(true);
  const [showHeatmap, setShowHeatmap] = useState(false);
  const [flipAttack, setFlipAttack] = useState(false);

  // HUD表示用ステート（間引いて更新）
  const [hud, setHud] = useState({ t: 0, hr: 120 as number | null, speed: 0 });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const timeRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(isPlaying);
  const rateRef = useRef<number>(playbackRate);
  const pulsePhaseRef = useRef<number>(0);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    rateRef.current = playbackRate;
  }, [playbackRate]);

  // CSVアップロード処理
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLoading(true);
    setError(null);

    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`${API_BASE}/api/pitch/upload`, {
        method: "POST",
        body: form,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.detail || `HTTP ${res.status}`);
      }
      const json: PitchData = await res.json();
      const firstActiveIdx = json.points.findIndex((p) => p.speed_kmh >= 5.0);
      const startIdx = firstActiveIdx >= 0 ? Math.max(0, firstActiveIdx - 3) : 0;
      const startPt = json.points[startIdx];

      setData(json);
      timeRef.current = startIdx;
      setHud({
        t: startPt?.t ?? 0,
        hr: startPt?.hr ?? null,
        speed: startPt?.speed_kmh ?? 0,
      });
      setIsPlaying(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "アップロードに失敗しました");
    } finally {
      setLoading(false);
    }
  };

  const jumpToNextSprint = () => {
    const curPt = data.points[Math.floor(timeRef.current || 0)];
    const curT = curPt ? curPt.t : 0;
    const nextSp = data.sprints.find((s) => s.t_start > curT + 2) ?? data.sprints[0];
    if (!nextSp) return;
    const targetIdx = data.points.findIndex((p) => p.t >= nextSp.t_start);
    if (targetIdx >= 0) {
      const dest = Math.max(0, targetIdx - 2);
      timeRef.current = dest;
      const pt = data.points[dest];
      if (pt) setHud({ t: pt.t, hr: pt.hr, speed: pt.speed_kmh });
      setIsPlaying(true);
    }
  };

  // 60fps Canvas描画ループ
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || data.points.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let animId = 0;
    let lastFrame = performance.now();
    let lastHudSync = 0;

    const W = canvas.width;
    const H = canvas.height;
    const pad = 28;
    const pitchW = W - pad * 2;
    const pitchH = H - pad * 2;

    const toCanvasX = (xMeters: number) =>
      pad + ((flipAttack ? 105 - xMeters : xMeters) / 105) * pitchW;
    const toCanvasY = (yMeters: number) => pad + (yMeters / 68) * pitchH;

    const drawPitch = () => {
      // 芝のストライプ
      ctx.fillStyle = "#0b2e1e";
      ctx.fillRect(0, 0, W, H);
      const stripes = 12;
      for (let i = 0; i < stripes; i++) {
        ctx.fillStyle = i % 2 === 0 ? "#0f3d28" : "#12472f";
        ctx.fillRect(pad + (pitchW / stripes) * i, pad, pitchW / stripes, pitchH);
      }

      // 白線
      ctx.strokeStyle = "rgba(255,255,255,0.45)";
      ctx.lineWidth = 1.6;
      ctx.strokeRect(pad, pad, pitchW, pitchH);

      // ハーフウェイライン＆センターサークル
      const midX = pad + pitchW / 2;
      const midY = pad + pitchH / 2;
      ctx.beginPath();
      ctx.moveTo(midX, pad);
      ctx.lineTo(midX, pad + pitchH);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(midX, midY, (9.15 / 105) * pitchW, 0, Math.PI * 2);
      ctx.stroke();

      // 左右ペナルティエリア
      const paW = (16.5 / 105) * pitchW;
      const paH = (40.3 / 68) * pitchH;
      const paY = midY - paH / 2;
      ctx.strokeRect(pad, paY, paW, paH);
      ctx.strokeRect(pad + pitchW - paW, paY, paW, paH);

      // 攻撃方向ガイド
      ctx.fillStyle = "rgba(255,255,255,0.5)";
      ctx.font = "11px sans-serif";
      ctx.fillText("自陣ゴール", pad + 6, pad - 8);
      ctx.fillText("相手ゴール（攻撃方向 →）", pad + pitchW - 145, pad - 8);
    };

    const drawArrow = (x1: number, y1: number, x2: number, y2: number, color: string) => {
      const headLen = 9;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 2.4;

      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    };

    const render = (now: number) => {
      const dt = Math.min((now - lastFrame) / 1000, 0.1);
      lastFrame = now;

      const maxIdx = Math.max(0, data.points.length - 1);

      if (isPlayingRef.current && maxIdx > 0) {
        timeRef.current += dt * rateRef.current;
        if (!Number.isFinite(timeRef.current) || timeRef.current >= maxIdx) {
          timeRef.current = 0;
        }
      }

      const safeT = Number.isFinite(timeRef.current)
        ? Math.max(0, Math.min(timeRef.current, maxIdx))
        : 0;
      const idx = Math.floor(safeT);
      const nextIdx = Math.min(idx + 1, maxIdx);
      const frac = safeT - idx;

      const p0 = data.points[idx];
      const p1 = data.points[nextIdx];
      if (!p0 || !p1) {
        animId = requestAnimationFrame(render);
        return;
      }

      const curT = p0.t;
      const curX = p0.x + (p1.x - p0.x) * frac;
      const curY = p0.y + (p1.y - p0.y) * frac;
      const curSpeed = p0.speed_kmh + (p1.speed_kmh - p0.speed_kmh) * frac;
      const curHr = p0.hr !== null && p1.hr !== null ? p0.hr + (p1.hr - p0.hr) * frac : p0.hr;

      // 心拍数に応じた脈動位相の進行（実際のBPMテンポで鼓動）
      const bpm = curHr && curHr > 40 ? curHr : 70;
      pulsePhaseRef.current = (pulsePhaseRef.current + dt * (bpm / 60)) % 1;

      drawPitch();

      // ヒートマップ（行動エリア密度）
      if (showHeatmap) {
        for (let i = 0; i <= idx; i += 2) {
          const pt = data.points[i];
          const cx = toCanvasX(pt.x);
          const cy = toCanvasY(pt.y);
          const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, 16);
          grad.addColorStop(0, "rgba(251, 191, 36, 0.10)");
          grad.addColorStop(1, "rgba(251, 191, 36, 0)");
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(cx, cy, 16, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // これまで発生したスプリント矢印
      if (showSprints) {
        for (const sp of data.sprints) {
          if (sp.t_start > curT) break;
          const sx1 = toCanvasX(sp.x1);
          const sy1 = toCanvasY(sp.y1);
          const sx2 = toCanvasX(sp.x2);
          const sy2 = toCanvasY(sp.y2);
          const isAttack = sx2 >= sx1;
          const isRecent = curT - sp.t_end < 15;
          const color = isAttack
            ? isRecent ? "rgba(249, 115, 22, 0.95)" : "rgba(249, 115, 22, 0.4)"
            : isRecent ? "rgba(56, 189, 248, 0.95)" : "rgba(56, 189, 248, 0.4)";
          drawArrow(sx1, sy1, sx2, sy2, color);
        }
      }

      // 直近25秒の走行残像トレイル
      const trailStart = Math.max(0, idx - 25);
      for (let i = trailStart; i < idx; i++) {
        const a = data.points[i];
        const b = data.points[i + 1];
        const alpha = (i - trailStart) / 25;
        ctx.strokeStyle =
          b.speed_kmh >= 20
            ? `rgba(244, 63, 94, ${alpha})`
            : `rgba(255, 255, 255, ${alpha * 0.65})`;
        ctx.lineWidth = b.speed_kmh >= 20 ? 3.5 : 2;
        ctx.beginPath();
        ctx.moveTo(toCanvasX(a.x), toCanvasY(a.y));
        ctx.lineTo(toCanvasX(b.x), toCanvasY(b.y));
        ctx.stroke();
      }

      // 選手マーカー＆心拍パルス波紋
      const px = toCanvasX(curX);
      const py = toCanvasY(curY);
      const zone = getHrZone(curHr);

      const pulseRadius = 10 + pulsePhaseRef.current * 28;
      const pulseAlpha = (1 - pulsePhaseRef.current) * 0.75;
      ctx.strokeStyle = zone.color;
      ctx.globalAlpha = pulseAlpha;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(px, py, pulseRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;

      // 選手ドット本体
      ctx.fillStyle = zone.color;
      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.stroke();

      // ドット上のBPMラベル
      if (curHr !== null) {
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 11px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(`${Math.round(curHr)} bpm`, px, py - 15);
        ctx.textAlign = "start";
      }

      // HUD数値は10fpsで軽量同期
      if (now - lastHudSync > 100) {
        lastHudSync = now;
        setHud({ t: Math.floor(curT), hr: curHr, speed: curSpeed });
      }

      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, [data, showSprints, showHeatmap, flipAttack]);

  const zone = getHrZone(hud.hr);

  return (
    <div style={{ padding: 20, maxWidth: 980, margin: "0 auto", color: "#e2e8f0", background: "#0f172a", borderRadius: 12 }}>
      {/* ヘッダー＆ファイルアップロード */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12, marginBottom: 16 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>ピッチ行動エリア × 心拍パルス可視化</h2>
          <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4 }}>
            表示中: {data.filename}（全 {data.points.length} 秒）
            {data.detected_columns && (
              <span style={{ marginLeft: 8, color: "#64748b" }}>
                [lat={data.detected_columns.lat ?? "なし"}, lon={data.detected_columns.lon ?? "なし"}, spd={data.detected_columns.speed ?? "なし"}, hr={data.detected_columns.hr ?? "なし"}]
              </span>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label style={{ background: "#2563eb", padding: "8px 14px", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>
            {loading ? "解析中..." : "RAW CSVを読み込む"}
            <input type="file" accept=".csv" onChange={handleFileUpload} style={{ display: "none" }} />
          </label>
          <button
            onClick={() => {
              setData(createDemoData());
              timeRef.current = 0;
              setIsPlaying(true);
            }}
            style={{ background: "#334155", color: "#e2e8f0", border: "none", padding: "8px 12px", borderRadius: 6, cursor: "pointer", fontSize: 13 }}
          >
            デモデータ
          </button>
        </div>
      </div>

      {error && (
        <div style={{ background: "#7f1d1d", color: "#fecaca", padding: "10px 14px", borderRadius: 6, marginBottom: 12, fontSize: 13 }}>
          {error}
        </div>
      )}

      {/* リアルタイムHUD */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 10, marginBottom: 14 }}>
        <div style={{ background: "#1e293b", padding: 12, borderRadius: 8 }}>
          <div style={{ fontSize: 11, color: "#94a3b8" }}>経過時間</div>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{formatTime(hud.t)}</div>
        </div>
        <div style={{ background: "#1e293b", padding: 12, borderRadius: 8, borderLeft: `4px solid ${zone.color}` }}>
          <div style={{ fontSize: 11, color: "#94a3b8" }}>心拍数 / ゾーン</div>
          <div style={{ fontSize: 22, fontWeight: 700, color: zone.color }}>
            {hud.hr !== null ? `${Math.round(hud.hr)} bpm` : "--"}
          </div>
          <div style={{ fontSize: 11, color: "#cbd5e1" }}>{zone.label}</div>
        </div>
        <div style={{ background: "#1e293b", padding: 12, borderRadius: 8 }}>
          <div style={{ fontSize: 11, color: "#94a3b8" }}>現在速度</div>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{hud.speed.toFixed(1)} km/h</div>
        </div>
        <div style={{ background: "#1e293b", padding: 12, borderRadius: 8 }}>
          <div style={{ fontSize: 11, color: "#94a3b8" }}>検出スプリント</div>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{data.sprints.length} 回</div>
        </div>
      </div>

      {/* サッカーピッチCanvas */}
      <canvas
        ref={canvasRef}
        width={900}
        height={560}
        style={{ width: "100%", height: "auto", borderRadius: 10, display: "block", border: "1px solid #334155" }}
      />

      {/* 再生コントロール＆シークバー */}
      <div style={{ marginTop: 14, background: "#1e293b", padding: 14, borderRadius: 8 }}>
        <input
          type="range"
          min={0}
          max={Math.max(1, data.points.length - 1)}
          value={Math.min(Math.floor(timeRef.current || 0), Math.max(0, data.points.length - 1))}
          onChange={(e) => {
            const val = Number(e.target.value);
            timeRef.current = val;
            const pt = data.points[val];
            if (pt) {
              setHud({ t: pt.t, hr: pt.hr, speed: pt.speed_kmh });
            }
          }}
          style={{ width: "100%", marginBottom: 10, accentColor: "#38bdf8" }}
        />

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button
              onClick={() => setIsPlaying((p) => !p)}
              style={{ background: "#10b981", color: "#fff", border: "none", padding: "6px 16px", borderRadius: 6, fontWeight: 700, cursor: "pointer" }}
            >
              {isPlaying ? "一時停止" : "再生"}
            </button>
            <button
              onClick={jumpToNextSprint}
              style={{ background: "#f97316", color: "#fff", border: "none", padding: "6px 12px", borderRadius: 6, fontWeight: 700, cursor: "pointer" }}
            >
              次のスプリントへ ⏭
            </button>
            {[1, 5, 10, 30, 60].map((r) => (
              <button
                key={r}
                onClick={() => setPlaybackRate(r)}
                style={{
                  background: playbackRate === r ? "#38bdf8" : "#334155",
                  color: playbackRate === r ? "#0f172a" : "#e2e8f0",
                  border: "none",
                  padding: "5px 10px",
                  borderRadius: 6,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {r}x
              </button>
            ))}
          </div>

          <div style={{ display: "flex", gap: 14, fontSize: 13 }}>
            <label style={{ cursor: "pointer" }}>
              <input type="checkbox" checked={showSprints} onChange={(e) => setShowSprints(e.target.checked)} /> スプリント矢印
            </label>
            <label style={{ cursor: "pointer" }}>
              <input type="checkbox" checked={showHeatmap} onChange={(e) => setShowHeatmap(e.target.checked)} /> ヒートマップ
            </label>
            <label style={{ cursor: "pointer" }}>
              <input type="checkbox" checked={flipAttack} onChange={(e) => setFlipAttack(e.target.checked)} /> 攻守反転
            </label>
          </div>
        </div>
      </div>

      {/* 15分刻みサマリー（個人FBシート用） */}
      {data.intervals_15m.length > 0 && (
        <div style={{ marginTop: 14, background: "#1e293b", padding: 14, borderRadius: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>15分ごとの推移サマリー</div>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, textAlign: "right" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid #334155", color: "#94a3b8" }}>
                <th style={{ textAlign: "left", padding: "6px 8px" }}>時間帯</th>
                <th style={{ padding: "6px 8px" }}>走行距離 (m)</th>
                <th style={{ padding: "6px 8px" }}>≥14km/h (m)</th>
                <th style={{ padding: "6px 8px" }}>最大速度 (km/h)</th>
                <th style={{ padding: "6px 8px" }}>平均心拍 (bpm)</th>
              </tr>
            </thead>
            <tbody>
              {data.intervals_15m.map((row) => (
                <tr key={row.label} style={{ borderBottom: "1px solid #1e293b" }}>
                  <td style={{ textAlign: "left", padding: "6px 8px", fontWeight: 600 }}>{row.label}</td>
                  <td style={{ padding: "6px 8px" }}>{row.distance_m}</td>
                  <td style={{ padding: "6px 8px" }}>{row.hsr_m}</td>
                  <td style={{ padding: "6px 8px" }}>{row.max_speed_kmh}</td>
                  <td style={{ padding: "6px 8px" }}>{row.avg_hr ?? "--"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
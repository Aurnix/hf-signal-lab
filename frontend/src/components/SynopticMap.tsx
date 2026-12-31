import React, { useCallback, useEffect, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { LocateFixed, Pause, Play, ZoomIn, ZoomOut } from "lucide-react";
import { fmtBaro, fmtTemp, fmtWind } from "../api";
import type {
  DashboardPayload,
  MapLayerFlags,
  SavedLocation,
  UnitSystem,
} from "../types";

interface Props {
  location: SavedLocation;
  dashboard: DashboardPayload | null;
  layers: MapLayerFlags;
  onToggleLayer: (key: keyof MapLayerFlags) => void;
  units: UnitSystem;
}

interface HoverInfo {
  x: number;
  y: number;
  title: string;
  lines: string[];
}

function drawWindBarb(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  speedKt: number,
  dirDeg: number,
  color: string
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.55;

  if (speedKt < 2.5) {
    ctx.beginPath();
    ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Meteorological convention: staff points INTO the wind (direction wind comes FROM)
  ctx.rotate((dirDeg * Math.PI) / 180);

  const staffLen = 22;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, -staffLen);
  ctx.stroke();

  // Origin dot
  ctx.beginPath();
  ctx.arc(0, 0, 1.8, 0, Math.PI * 2);
  ctx.fill();

  let rem = Math.round(speedKt / 5) * 5;
  let pos = -staffLen;

  // 50 kt pennants
  while (rem >= 50) {
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(9, pos + 2.5);
    ctx.lineTo(0, pos + 5);
    ctx.closePath();
    ctx.fill();
    pos += 6.5;
    rem -= 50;
  }
  // 10 kt full feathers
  while (rem >= 10) {
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(9, pos - 3);
    ctx.stroke();
    pos += 3.6;
    rem -= 10;
  }
  // 5 kt half feather
  if (rem >= 5) {
    if (pos === -staffLen) pos += 3.5;
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(5, pos - 1.8);
    ctx.stroke();
  }
  ctx.restore();
}

export const SynopticMap: React.FC<Props> = ({
  location,
  dashboard,
  layers,
  onToggleLayer,
  units,
}) => {
  const mapDivRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [looping, setLooping] = useState(false);
  const [radarIdx, setRadarIdx] = useState(0);
  const [hover, setHover] = useState<HoverInfo | null>(null);

  const synoptic = dashboard?.synoptic ?? null;
  const radarFrames = synoptic?.rainviewer?.radar ?? [];
  const satFrames = synoptic?.rainviewer?.satellite ?? [];

  // Keep latest frame selected when frames refresh and not looping
  useEffect(() => {
    if (radarFrames.length > 0 && !looping) {
      // Latest "past" frame (before nowcast)
      const pastCount = radarFrames.filter((f) => f.kind === "past").length;
      setRadarIdx(Math.max(0, pastCount - 1));
    }
  }, [radarFrames.length, looping]);

  // Radar loop timer
  useEffect(() => {
    if (!looping || radarFrames.length < 2) return;
    const id = window.setInterval(() => {
      setRadarIdx((prev) => (prev + 1) % radarFrames.length);
    }, 750);
    return () => window.clearInterval(id);
  }, [looping, radarFrames.length]);

  // Initialize MapLibre GL with dark cartographic raster basemap
  useEffect(() => {
    if (!mapDivRef.current || mapRef.current) return;
    const map = new maplibregl.Map({
      container: mapDivRef.current,
      style: {
        version: 8,
        sources: {
          "esri-dark-base": {
            type: "raster",
            tiles: [
              "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
            ],
            tileSize: 256,
            attribution: "© Esri · NOAA · Open-Meteo · RainViewer",
          },
          "esri-dark-ref": {
            type: "raster",
            tiles: [
              "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
            ],
            tileSize: 256,
          },
        },
        layers: [
          {
            id: "bg",
            type: "background",
            paint: { "background-color": "#080c12" },
          },
          {
            id: "esri-dark-base-layer",
            type: "raster",
            source: "esri-dark-base",
            paint: {
              "raster-brightness-max": 0.72,
              "raster-contrast": 0.22,
              "raster-saturation": -0.25,
            },
          },
          {
            id: "esri-dark-ref-layer",
            type: "raster",
            source: "esri-dark-ref",
            paint: {
              "raster-opacity": 0.55,
            },
          },
        ],
      },
      center: [location.lon, location.lat],
      zoom: 4.1,
      minZoom: 2,
      maxZoom: 12,
      preserveDrawingBuffer: true,
      attributionControl: { compact: true },
    });

    map.on("load", () => {
      map.resize();
      setMapReady(true);
    });

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, []);

  // Fly smoothly when active QTH changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    map.easeTo({ center: [location.lon, location.lat], zoom: 4.1, duration: 700 });
  }, [location.id, location.lat, location.lon, mapReady]);

  // Sync RainViewer Radar + GOES IR Satellite raster layers
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const removeIf = (id: string) => {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    };

    // GOES IR Satellite layer
    removeIf("sat-ir-layer");
    if (layers.sat_ir && satFrames.length > 0) {
      const satUrl = satFrames[satFrames.length - 1].tile_url;
      map.addSource("sat-ir-layer", {
        type: "raster",
        tiles: [satUrl],
        tileSize: 256,
      });
      map.addLayer({
        id: "sat-ir-layer",
        type: "raster",
        source: "sat-ir-layer",
        paint: {
          "raster-opacity": 0.42,
          "raster-saturation": -0.5,
        },
      });
    }

    // RainViewer Radar layer
    removeIf("radar-layer");
    if (layers.radar && radarFrames.length > 0) {
      const frame = radarFrames[Math.min(radarIdx, radarFrames.length - 1)];
      if (frame) {
        map.addSource("radar-layer", {
          type: "raster",
          tiles: [frame.tile_url],
          tileSize: 256,
        });
        map.addLayer({
          id: "radar-layer",
          type: "raster",
          source: "radar-layer",
          paint: {
            "raster-opacity": 0.62,
          },
        });
      }
    }
  }, [mapReady, layers.radar, layers.sat_ir, radarIdx, radarFrames, satFrames]);

  // Synchronized High-DPI Meteorological Canvas Overlay
  const renderOverlay = useCallback(() => {
    const map = mapRef.current;
    const canvas = canvasRef.current;
    if (!map || !canvas) return;

    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue("--accent").trim() || "#58a6ff";
    const okColor = cs.getPropertyValue("--ok").trim() || "#3fb950";
    const warnColor = cs.getPropertyValue("--warn").trim() || "#f59e0b";
    const errColor = cs.getPropertyValue("--err").trim() || "#f85149";

    // 0. Subtle Tactical Lat/Lon Graticule (always visible, even offline)
    ctx.save();
    ctx.strokeStyle = "rgba(130, 165, 205, 0.11)";
    ctx.fillStyle = "rgba(130, 165, 205, 0.36)";
    ctx.lineWidth = 0.8;
    ctx.font = '500 9px "JetBrains Mono", monospace';
    const bnd = map.getBounds();
    const latStart = Math.floor(bnd.getSouth() / 5) * 5;
    const latEnd = Math.ceil(bnd.getNorth() / 5) * 5;
    const lonStart = Math.floor(bnd.getWest() / 5) * 5;
    const lonEnd = Math.ceil(bnd.getEast() / 5) * 5;
    for (let lt = latStart; lt <= latEnd; lt += 5) {
      if (lt < -80 || lt > 80) continue;
      const p0 = map.project([bnd.getWest(), lt]);
      const p1 = map.project([bnd.getEast(), lt]);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
      ctx.fillText(`${Math.abs(lt)}°${lt >= 0 ? "N" : "S"}`, 6, p0.y - 3);
    }
    for (let ln = lonStart; ln <= lonEnd; ln += 5) {
      const p0 = map.project([ln, Math.max(-80, bnd.getSouth())]);
      const p1 = map.project([ln, Math.min(80, bnd.getNorth())]);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }
    ctx.restore();

    if (synoptic) {
      // 1. Solar Grayline Terminator & Night Veil
      if (layers.grayline && synoptic.grayline?.terminator_line?.length > 2) {
        ctx.save();
        ctx.beginPath();
        synoptic.grayline.night_polygon.forEach(([lon, lat], idx) => {
          const p = map.project([lon, lat]);
          if (idx === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.closePath();
        ctx.fillStyle = "rgba(4, 8, 18, 0.28)";
        ctx.fill();

        ctx.beginPath();
        synoptic.grayline.terminator_line.forEach(([lon, lat], idx) => {
          const p = map.project([lon, lat]);
          if (idx === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.strokeStyle = warnColor;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.restore();
      }

      // 2. Real MSLP Isobars + Inline Pressure Labels
      if (layers.isobars && synoptic.isobars?.length) {
        ctx.save();
        ctx.font = '700 10px "JetBrains Mono", monospace';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";

        for (const iso of synoptic.isobars) {
          const isLow = iso.hpa <= 1004;
          const isHigh = iso.hpa >= 1024;
          ctx.strokeStyle = isLow
            ? "rgba(248, 81, 73, 0.72)"
            : isHigh
            ? "rgba(88, 166, 255, 0.78)"
            : "rgba(148, 184, 218, 0.56)";
          ctx.lineWidth = iso.hpa % 8 === 0 ? 1.6 : 1.05;

          for (const line of iso.lines) {
            if (line.length < 2) continue;
            ctx.beginPath();
            const pts = line.map(([lon, lat]) => map.project([lon, lat]));
            pts.forEach((p, idx) => {
              if (idx === 0) ctx.moveTo(p.x, p.y);
              else ctx.lineTo(p.x, p.y);
            });
            ctx.stroke();

            // Inline numeric contour pill at midpoint
            const mid = pts[Math.floor(pts.length / 2)];
            if (
              mid.x > 30 &&
              mid.x < rect.width - 30 &&
              mid.y > 35 &&
              mid.y < rect.height - 45
            ) {
              const label = `${iso.hpa}`;
              const tw = ctx.measureText(label).width + 8;
              ctx.fillStyle = "rgba(11, 14, 20, 0.82)";
              ctx.fillRect(mid.x - tw / 2, mid.y - 7, tw, 14);
              ctx.fillStyle = isLow ? errColor : isHigh ? accent : "#b8d0e8";
              ctx.fillText(label, mid.x, mid.y + 0.5);
            }
          }
        }
        ctx.restore();
      }

      // 3. Real Baroclinic Thermal Fronts (Cold = Blue Triangles, Warm = Red Semicircles)
      if (layers.fronts && synoptic.fronts?.length) {
        ctx.save();
        for (const front of synoptic.fronts) {
          const pts = front.coordinates.map(([lon, lat]) => map.project([lon, lat]));
          if (pts.length < 2) continue;
          const color = front.type === "cold" ? "#38bdf8" : "#f85149";
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
          ctx.stroke();

          // Draw meteorological pips along front segments
          for (let i = 0; i < pts.length - 1; i++) {
            const p0 = pts[i];
            const p1 = pts[i + 1];
            const mx = (p0.x + p1.x) / 2;
            const my = (p0.y + p1.y) / 2;
            const ang = Math.atan2(p1.y - p0.y, p1.x - p0.x);
            ctx.save();
            ctx.translate(mx, my);
            ctx.rotate(ang);
            if (front.type === "cold") {
              ctx.beginPath();
              ctx.moveTo(-5, 0);
              ctx.lineTo(5, 0);
              ctx.lineTo(0, 8);
              ctx.closePath();
              ctx.fill();
            } else {
              ctx.beginPath();
              ctx.arc(0, 0, 5.5, 0, Math.PI, true);
              ctx.fill();
            }
            ctx.restore();
          }
        }
        ctx.restore();
      }

      // 4. Real WMO Wind Barbs
      if (layers.wind_barbs && synoptic.wind_barbs?.length) {
        for (const b of synoptic.wind_barbs) {
          const p = map.project([b.lon, b.lat]);
          if (p.x < 12 || p.x > rect.width - 12 || p.y < 36 || p.y > rect.height - 42)
            continue;
          const c =
            b.speed_kt >= 25
              ? warnColor
              : b.speed_kt >= 12
              ? "#9cd3ff"
              : "rgba(195, 222, 248, 0.88)";
          drawWindBarb(ctx, p.x, p.y, b.speed_kt, b.dir_deg, c);
        }
      }

      // 5. Real H & L Pressure Centers
      if (layers.isobars && synoptic.centers?.length) {
        ctx.save();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (const c of synoptic.centers) {
          const p = map.project([c.lon, c.lat]);
          if (p.x < 10 || p.x > rect.width - 10 || p.y < 30 || p.y > rect.height - 35)
            continue;
          const col = c.type === "H" ? "#38bdf8" : "#f85149";
          // Subtle glow halo
          ctx.fillStyle = "rgba(8, 12, 18, 0.78)";
          ctx.beginPath();
          ctx.arc(p.x, p.y, 17, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.4;
          ctx.stroke();

          ctx.font = '800 18px "JetBrains Mono", monospace';
          ctx.fillStyle = col;
          ctx.fillText(c.type, p.x, p.y - 1);

          ctx.font = '700 10px "JetBrains Mono", monospace';
          ctx.fillStyle = "#eef4fa";
          ctx.fillText(`${Math.round(c.hpa)} hPa`, p.x, p.y + 24);
        }
        ctx.restore();
      }

      // 6. Regional Live METAR Station Pins
      if (layers.metar_pins && synoptic.metar_pins?.length) {
        ctx.save();
        ctx.font = '600 9.5px "JetBrains Mono", monospace';
        for (const m of synoptic.metar_pins) {
          const p = map.project([m.lon, m.lat]);
          if (p.x < 14 || p.x > rect.width - 14 || p.y < 36 || p.y > rect.height - 42)
            continue;
          const col =
            m.flt_cat === "LIFR"
              ? "#e879f9"
              : m.flt_cat === "IFR"
              ? errColor
              : m.flt_cat === "MVFR"
              ? accent
              : okColor;
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#080c12";
          ctx.lineWidth = 1;
          ctx.stroke();

          const tStr =
            units === "imperial"
              ? m.temp_f != null
                ? `${Math.round(m.temp_f)}°`
                : ""
              : m.temp_c != null
              ? `${Math.round(m.temp_c)}°`
              : "";
          ctx.fillStyle = "rgba(220, 234, 248, 0.85)";
          ctx.fillText(`${m.icao} ${tStr}`, p.x + 6, p.y + 3);
        }
        ctx.restore();
      }
    }

    // 7. Active QTH Target Reticle
    const q = map.project([location.lon, location.lat]);
    ctx.save();
    ctx.strokeStyle = okColor;
    ctx.fillStyle = okColor;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(q.x, q.y, 11, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(q.x - 16, q.y);
    ctx.lineTo(q.x - 6, q.y);
    ctx.moveTo(q.x + 6, q.y);
    ctx.lineTo(q.x + 16, q.y);
    ctx.moveTo(q.x, q.y - 16);
    ctx.lineTo(q.x, q.y - 6);
    ctx.moveTo(q.x, q.y + 6);
    ctx.lineTo(q.x, q.y + 16);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(q.x, q.y, 3.5, 0, Math.PI * 2);
    ctx.fill();

    // Label tag next to QTH
    const tag = `${location.grid} · ${location.icao || location.name.split(",")[0]}`;
    ctx.font = '700 10.5px "JetBrains Mono", monospace';
    const tw = ctx.measureText(tag).width + 10;
    ctx.fillStyle = "rgba(11, 14, 20, 0.9)";
    ctx.fillRect(q.x + 14, q.y - 9, tw, 18);
    ctx.strokeStyle = okColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(q.x + 14, q.y - 9, tw, 18);
    ctx.fillStyle = okColor;
    ctx.fillText(tag, q.x + 19, q.y + 3.5);
    ctx.restore();
  }, [location, synoptic, layers, units]);

  useEffect(() => {
    const map = mapRef.current;
    const container = mapDivRef.current;
    if (!map) return;
    renderOverlay();
    const onMove = () => renderOverlay();
    map.on("move", onMove);
    map.on("resize", onMove);
    map.on("idle", onMove);
    const ro =
      container && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            map.resize();
            renderOverlay();
          })
        : null;
    if (ro && container) ro.observe(container);
    return () => {
      map.off("move", onMove);
      map.off("resize", onMove);
      map.off("idle", onMove);
      ro?.disconnect();
    };
  }, [mapReady, renderOverlay]);

  // Interactive hover probe for METAR pins & wind grid points
  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const map = mapRef.current;
    if (!map || !synoptic) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (layers.metar_pins) {
      for (const m of synoptic.metar_pins) {
        const p = map.project([m.lon, m.lat]);
        if (Math.hypot(p.x - mx, p.y - my) < 12) {
          setHover({
            x: mx,
            y: my,
            title: `${m.icao} — ${m.name} [${m.flt_cat}]`,
            lines: [
              `Temp: ${fmtTemp(m.temp_f, m.temp_c, units)} · Wind: ${m.wind_dir}° @ ${m.wind_kt} kt`,
              m.raw,
            ],
          });
          return;
        }
      }
    }

    if (layers.wind_barbs) {
      for (const b of synoptic.wind_barbs) {
        const p = map.project([b.lon, b.lat]);
        if (Math.hypot(p.x - mx, p.y - my) < 12) {
          setHover({
            x: mx,
            y: my,
            title: `Synoptic Grid ${b.lat.toFixed(1)}°, ${b.lon.toFixed(1)}°`,
            lines: [
              `MSLP: ${b.pressure_hpa} hPa · Temp: ${fmtTemp(b.temp_f, b.temp_c, units)}`,
              `10m Wind: ${b.dir_deg}° @ ${b.speed_kt} kt`,
            ],
          });
          return;
        }
      }
    }
    setHover(null);
  };

  const cur = dashboard?.weather.current;
  const metrics = dashboard?.wx_bundle.metrics;
  const activeRadarFrame = radarFrames[Math.min(radarIdx, Math.max(0, radarFrames.length - 1))];
  const radarStamp = activeRadarFrame
    ? new Date(activeRadarFrame.time * 1000).toISOString().slice(11, 16) +
      "Z" +
      (activeRadarFrame.kind === "nowcast" ? " FCST" : "")
    : "";

  return (
    <div className="panel" style={{ flex: 1.55 }}>
      <div className="panel-head">
        <span>SYNOPTIC WEATHER CHART &amp; LIVE WIND / RADAR FIELD</span>
        <span style={{ color: "var(--text-dim)", fontWeight: 500 }}>
          {synoptic
            ? `MSLP ${synoptic.pressure_range.min_hpa}–${synoptic.pressure_range.max_hpa} hPa · ${synoptic.isobars.length} ISOBARS · ${synoptic.centers.length} H/L`
            : "LOADING SYNOPTIC GRID..."}
        </span>
      </div>

      <div
        className="map-stage"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHover(null)}
      >
        <div ref={mapDivRef} style={{ width: "100%", height: "100%" }} />
        <canvas ref={canvasRef} className="map-canvas-overlay" />

        {/* Top Bracket Layer Controls */}
        <div className="map-overlay-top">
          <div className="bracket-bar">
            <button
              className={`bracket-btn ${layers.radar ? "ok-active" : ""}`}
              onClick={() => onToggleLayer("radar")}
            >
              [Radar]
            </button>
            <button
              className={`bracket-btn ${layers.isobars ? "active" : ""}`}
              onClick={() => onToggleLayer("isobars")}
            >
              [Isobars]
            </button>
            <button
              className={`bracket-btn ${layers.wind_barbs ? "active" : ""}`}
              onClick={() => onToggleLayer("wind_barbs")}
            >
              [Wind Barbs]
            </button>
            <button
              className={`bracket-btn ${layers.fronts ? "active" : ""}`}
              onClick={() => onToggleLayer("fronts")}
            >
              [Fronts]
            </button>
            <button
              className={`bracket-btn ${layers.sat_ir ? "active" : ""}`}
              onClick={() => onToggleLayer("sat_ir")}
            >
              [Sat IR]
            </button>
            <button
              className={`bracket-btn ${layers.grayline ? "active" : ""}`}
              onClick={() => onToggleLayer("grayline")}
            >
              [Grayline]
            </button>
            <button
              className={`bracket-btn ${layers.metar_pins ? "active" : ""}`}
              onClick={() => onToggleLayer("metar_pins")}
            >
              [METARs]
            </button>
            {layers.radar && radarFrames.length > 1 && (
              <button
                className={`bracket-btn ${looping ? "ok-active" : ""}`}
                onClick={() => setLooping((v) => !v)}
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
              >
                {looping ? <Pause size={10} /> : <Play size={10} />}
                Loop {radarStamp}
              </button>
            )}
          </div>

          <div className="bracket-bar">
            <button
              className="bracket-btn"
              onClick={() => mapRef.current?.zoomIn()}
              title="Zoom In"
            >
              <ZoomIn size={11} />
            </button>
            <button
              className="bracket-btn"
              onClick={() => mapRef.current?.zoomOut()}
              title="Zoom Out"
            >
              <ZoomOut size={11} />
            </button>
            <button
              className="bracket-btn"
              onClick={() =>
                mapRef.current?.easeTo({
                  center: [location.lon, location.lat],
                  zoom: 4.7,
                  duration: 500,
                })
              }
              title="Recenter on Active QTH"
            >
              <LocateFixed size={11} />
            </button>
          </div>
        </div>

        {/* Hover Tooltip */}
        {hover && (
          <div
            className="map-tooltip"
            style={{
              left: Math.min(hover.x + 14, 480),
              top: Math.max(42, hover.y - 12),
            }}
          >
            <div style={{ fontWeight: 700, color: "var(--accent)", marginBottom: 2 }}>
              {hover.title}
            </div>
            {hover.lines.map((line, idx) => (
              <div key={idx} style={{ color: "var(--text)", fontSize: 10 }}>
                {line}
              </div>
            ))}
          </div>
        )}

        {/* Bottom Floating Telemetry Strip (matching Screenshot #1) */}
        <div className="map-overlay-bottom">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ color: "var(--ok)" }}>{location.grid}</strong>
            <span style={{ color: "var(--text-mute)" }}>|</span>
            <strong style={{ color: "var(--text-value)" }}>
              {fmtTemp(cur?.temp_f, cur?.temp_c, units)}
            </strong>
            <span style={{ color: "var(--text-dim)" }}>
              (FL {fmtTemp(cur?.feels_f, cur?.feels_c, units)})
            </span>
            <span style={{ color: "var(--text-mute)" }}>|</span>
            <span>
              {cur
                ? fmtWind(
                    cur.wind_dir_card,
                    cur.wind_kt,
                    cur.gust_kt,
                    cur.wind_kmh,
                    cur.gust_kmh,
                    units
                  )
                : "—"}
            </span>
            <span style={{ color: "var(--text-mute)" }}>|</span>
            <span style={{ color: "var(--accent)" }}>
              {fmtBaro(cur?.baro_hpa, cur?.baro_inhg, units)}{" "}
              {cur?.baro_trend_arrow || ""}
            </span>
            <span style={{ color: "var(--text-mute)" }}>|</span>
            <span style={{ color: "var(--warn)", fontWeight: 700 }}>
              {(cur?.condition || "—").toUpperCase()}
            </span>
          </div>

          <div style={{ color: "var(--text-soft)", fontSize: 10.5 }}>
            WX-BUNDLE [
            <strong style={{ color: "var(--ok)" }}>
              {metrics
                ? `${(metrics.fireball_l4_est_bytes / 1024).toFixed(2)} KB, ${metrics.effective_ratio}x`
                : "—"}
            </strong>
            ]
          </div>
        </div>
      </div>
    </div>
  );
};

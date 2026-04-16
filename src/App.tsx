import { useState, useRef, useCallback, useEffect } from 'react';
import lottie from 'lottie-web';
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';

// ─── Types ────────────────────────────────────────────────────────────────────

interface LottieData {
  fr: number;
  ip: number;
  op: number;
  w: number;
  h: number;
  nm?: string;
  [key: string]: unknown;
}

type Quality = 'lossless' | 'high' | 'medium' | 'small';

interface Config {
  bgColor: string;
  dpr: number;
  targetDuration: number; // seconds — FFmpeg framerate is adjusted to match
  quality: Quality;
  loop: boolean;
  fadeOut: boolean;
}

interface Output {
  url: string;
  size: number;
  filename: string;
  qualityLabel: string;
}

interface Progress {
  frame: number;
  total: number;
  stage: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const QUALITY_OPTIONS: Record<Quality, { label: string; args: string[] }> = {
  lossless: { label: 'Lossless',     args: ['-lossless', '1'] },
  high:     { label: 'High (q=95)',  args: ['-lossless', '0', '-quality', '95'] },
  medium:   { label: 'Medium (q=80)',args: ['-lossless', '0', '-quality', '80'] },
  small:    { label: 'Small (q=60)', args: ['-lossless', '0', '-quality', '60'] },
};

const FFMPEG_CDN = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm';

function autoDpr(w: number): number {
  if (w < 500)  return 4;
  if (w < 1000) return 2;
  return 1;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

const ffmpeg = new FFmpeg();

// ─── App ──────────────────────────────────────────────────────────────────────

export default function App() {
  const [lottieData, setLottieData]       = useState<LottieData | null>(null);
  const [fileName, setFileName]           = useState('');
  const [config, setConfig]               = useState<Config>({ bgColor: '#FFFFFF', dpr: 1, targetDuration: 0, quality: 'lossless', loop: true, fadeOut: false });
  const [durationInput, setDurationInput] = useState('');  // raw text field value
  const [converting, setConverting]       = useState(false);
  const [progress, setProgress]           = useState<Progress>({ frame: 0, total: 0, stage: '' });
  const [output, setOutput]               = useState<Output | null>(null);
  const [ffmpegReady, setFfmpegReady]     = useState(false);
  const [ffmpegLoading, setFfmpegLoading] = useState(false);
  const [error, setError]                 = useState('');
  const [dragging, setDragging]           = useState(false);

  const previewRef    = useRef<HTMLDivElement>(null);
  const captureDiv    = useRef<HTMLDivElement>(null);
  const captureCanvas = useRef<HTMLCanvasElement>(null);

  // Load FFmpeg on mount
  useEffect(() => {
    let cancelled = false;
    async function load() {
      setFfmpegLoading(true);
      try {
        await ffmpeg.load({
          coreURL: await toBlobURL(`${FFMPEG_CDN}/ffmpeg-core.js`, 'text/javascript'),
          wasmURL: await toBlobURL(`${FFMPEG_CDN}/ffmpeg-core.wasm`, 'application/wasm'),
        });
        if (!cancelled) setFfmpegReady(true);
      } catch {
        if (!cancelled) setError('Could not load FFmpeg. Check your connection and refresh.');
      } finally {
        if (!cancelled) setFfmpegLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  // Live preview — remount when lottieData changes
  useEffect(() => {
    if (!lottieData || !previewRef.current) return;
    const anim = lottie.loadAnimation({
      container: previewRef.current,
      renderer: 'svg',
      loop: true,
      autoplay: true,
      animationData: lottieData,
    });
    return () => anim.destroy();
  }, [lottieData]);

  const loadFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = JSON.parse(e.target?.result as string) as LottieData;
        if (!data.fr || !data.w || !data.h || !data.op) throw new Error('Invalid Lottie JSON');
        const naturalDur = parseFloat(((data.op - (data.ip ?? 0)) / data.fr).toFixed(2));
        setLottieData(data);
        setFileName(file.name.replace(/\.json$/i, ''));
        setConfig({ bgColor: '#FFFFFF', dpr: autoDpr(data.w), targetDuration: naturalDur, quality: 'lossless', loop: true, fadeOut: false });
        setDurationInput(String(naturalDur));
        setOutput(null);
        setError('');
      } catch {
        setError("Could not parse this file — make sure it's a valid Lottie JSON.");
      }
    };
    reader.readAsText(file);
  }, []);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file?.name.endsWith('.json')) loadFile(file);
    else setError('Please drop a .json file.');
  }, [loadFile]);

  const onFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) loadFile(file);
    e.target.value = '';
  };

  const commitDuration = () => {
    const val = parseFloat(durationInput);
    if (!isNaN(val) && val > 0) {
      setConfig(p => ({ ...p, targetDuration: val }));
    } else {
      // Reset to last valid value
      setDurationInput(String(config.targetDuration));
    }
  };

  // Derived values
  const totalFrames   = lottieData ? lottieData.op - (lottieData.ip ?? 0) : 0;
  const naturalDur    = lottieData ? totalFrames / lottieData.fr : 0;
  const outputFps     = config.targetDuration > 0 ? totalFrames / config.targetDuration : (lottieData?.fr ?? 30);
  const convMemMB     = lottieData ? (totalFrames * lottieData.w * config.dpr * lottieData.h * config.dpr * 4) / 1_000_000 : 0;
  const memWarn       = convMemMB > 800;

  const convert = async () => {
    if (!lottieData || !ffmpegReady || converting) return;
    setConverting(true);
    setOutput(null);
    setError('');

    const { bgColor, dpr, quality, loop, fadeOut } = config;
    const { w, h, ip } = lottieData;
    const canvasW = w * dpr;
    const canvasH = h * dpr;

    try {
      const container = captureDiv.current!;
      container.style.width  = `${w}px`;
      container.style.height = `${h}px`;

      const canvas = captureCanvas.current!;
      canvas.width  = canvasW;
      canvas.height = canvasH;
      const ctx = canvas.getContext('2d')!;

      const anim = lottie.loadAnimation({
        container,
        renderer: 'svg',
        loop: false,
        autoplay: false,
        animationData: lottieData,
      });

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Lottie load timed out')), 15_000);
        const done = () => { clearTimeout(timeout); resolve(); };
        if ((anim as unknown as { isLoaded: boolean }).isLoaded) done();
        else anim.addEventListener('DOMLoaded', done);
      });

      setProgress({ frame: 0, total: totalFrames, stage: 'Capturing frames' });

      for (let i = 0; i < totalFrames; i++) {
        anim.goToAndStop((ip ?? 0) + i, true);

        const svgEl = container.querySelector('svg');
        if (!svgEl) throw new Error('SVG element missing — try again');
        svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        svgEl.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        const svgString = new XMLSerializer().serializeToString(svgEl);
        const svgBlob   = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
        const svgUrl    = URL.createObjectURL(svgBlob);

        await new Promise<void>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            ctx.fillStyle = bgColor;
            ctx.fillRect(0, 0, canvasW, canvasH);
            ctx.drawImage(img, 0, 0, canvasW, canvasH);
            URL.revokeObjectURL(svgUrl);
            resolve();
          };
          img.onerror = () => { URL.revokeObjectURL(svgUrl); reject(new Error(`Frame ${i} render failed`)); };
          img.src = svgUrl;
        });

        const png = await new Promise<Blob>(res => canvas.toBlob(b => res(b!), 'image/png'));
        await ffmpeg.writeFile(`f${String(i).padStart(4, '0')}.png`, new Uint8Array(await png.arrayBuffer()));

        setProgress(p => ({ ...p, frame: i + 1 }));
        if (i % 4 === 0) await new Promise(r => setTimeout(r, 0));
      }

      anim.destroy();

      setProgress({ frame: totalFrames, total: totalFrames, stage: 'Encoding WebP' });
      ffmpeg.on('progress', ({ progress: p }) =>
        setProgress({ frame: Math.round(p * 100), total: 100, stage: 'Encoding WebP' })
      );

      // Fade out filter: fade to background color over the last 0.5s (or 25% of duration, whichever is shorter)
      const fadeDur   = Math.min(0.5, config.targetDuration * 0.25);
      const fadeStart = config.targetDuration - fadeDur;
      const bgHex     = bgColor.replace(/^#/, '');
      const vfArgs    = fadeOut ? ['-vf', `fade=t=out:st=${fadeStart}:d=${fadeDur}:color=${bgHex}`] : [];

      // -loop 0 = infinite, -loop 1 = play once
      await ffmpeg.exec([
        '-framerate', String(outputFps),
        '-i', 'f%04d.png',
        ...vfArgs,
        '-vcodec', 'libwebp_anim',
        '-compression_level', '6',
        '-loop', loop ? '0' : '1',
        '-preset', 'default',
        ...QUALITY_OPTIONS[quality].args,
        'out.webp',
      ]);

      const outData = await ffmpeg.readFile('out.webp');
      const outBlob = new Blob([new Uint8Array(outData as Uint8Array)], { type: 'image/webp' });

      setOutput({
        url:          URL.createObjectURL(outBlob),
        size:         outBlob.size,
        filename:     `${fileName || 'animation'}.webp`,
        qualityLabel: QUALITY_OPTIONS[quality].label,
      });

      for (let i = 0; i < totalFrames; i++) {
        try { await ffmpeg.deleteFile(`f${String(i).padStart(4, '0')}.png`); } catch { /* ignore */ }
      }
      try { await ffmpeg.deleteFile('out.webp'); } catch { /* ignore */ }

    } catch (e) {
      setError(`Conversion failed: ${(e as Error).message}`);
    } finally {
      setConverting(false);
      setProgress({ frame: 0, total: 0, stage: '' });
      ffmpeg.off('progress', () => {});
    }
  };

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-background text-foreground font-sans">

      {/* Header */}
      <header className="sticky top-0 z-10 border-b border-border bg-card/80 backdrop-blur-sm">
        <div className="max-w-5xl mx-auto px-6 py-3 flex items-center gap-3">
          <button
            onClick={() => { setLottieData(null); setOutput(null); setError(''); }}
            className="shrink-0 transition-opacity hover:opacity-80"
            title="Back to upload"
          >
            <img src="./logo.png" alt="Phase2" className="w-8 h-8 rounded-lg" />
          </button>
          <div className="flex items-baseline gap-2">
            <span className="font-heading font-bold text-base text-foreground">My Converter</span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {ffmpegLoading && (
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse inline-block" />
                Loading FFmpeg…
              </span>
            )}
            {ffmpegReady && (
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-green-500 inline-block" />
                Ready
              </span>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-6 py-8 space-y-6">

        {!lottieData ? (
          /* ── Landing ─────────────────────────────────────────────────────── */
          <>
          <div
            onDrop={onDrop}
            onDragOver={e => e.preventDefault()}
            onDragEnter={() => setDragging(true)}
            onDragLeave={() => setDragging(false)}
            onClick={() => document.getElementById('file-input')?.click()}
            className={`
              cursor-pointer rounded-xl border-2 border-dashed p-20 text-center
              transition-colors duration-150
              ${dragging ? 'border-accent bg-accent/5' : 'border-border hover:border-accent/50 hover:bg-muted/40'}
            `}
          >
            <div className="flex flex-col items-center gap-4">
              <div className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${dragging ? 'bg-accent/20' : 'bg-muted'}`}>
                <svg className={`w-6 h-6 transition-colors ${dragging ? 'text-accent' : 'text-muted-foreground'}`}
                  fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round"
                    d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                </svg>
              </div>
              <div>
                <p className="font-heading font-semibold text-foreground">{dragging ? 'Drop it!' : 'Drop Lottie JSON here'}</p>
                <p className="text-sm text-muted-foreground mt-1">or click to browse</p>
              </div>
              <p className="text-xs text-muted-foreground">Exports from After Effects, LottieFiles, or Jitter</p>
            </div>
            <input id="file-input" type="file" accept=".json" className="hidden" onChange={onFileInput} />
          </div>

          <p className="text-xs text-muted-foreground/50 leading-relaxed mt-4">
            This is my file converter. There are many like it, but this one is mine. My file converter is my best friend. It is my life. I must master it as I must master my life. My file converter, without me, is useless. Without my file converter, I am useless. I must convert my file converter true. I must encode cleaner than my enemy who is trying to ship JPEGs. I must convert before he converts me. I will. My file converter and I know that what counts in shipping is not the formats we try, the noise of our build, nor the smoke we make. We know that it is the WebPs that count. We will ship. My file converter is human, even as I, because it is my life. Thus, I will learn it as a brother. I will learn its weaknesses, its strength, its codecs, its compression, its lossless and its lossy. I will keep my file converter clean and ready, even as I am clean and ready. We will become part of each other. We will. Before God, I swear this creed. My file converter and I are the defenders of my bandwidth. We are the masters of our assets. We are the saviors of my load time. So be it, until victory is shipped and there is no enemy, but peace.
          </p>
          </>
        ) : (
          /* ── Workspace ───────────────────────────────────────────────────── */
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">

            {/* Left column: preview + output */}
            <div className="space-y-4">

              {/* Preview — no height cap, let the animation be its natural size */}
              <div style={{ background: config.bgColor }} className="rounded-xl overflow-hidden">
                <div ref={previewRef} className="w-full" />
              </div>

              {/* File info bar */}
              <div className="flex items-center justify-between">
                <div>
                  <p className="font-heading font-semibold text-sm">{fileName}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {lottieData.w}×{lottieData.h}px · {lottieData.fr} fps · {naturalDur.toFixed(2)}s · {totalFrames} frames
                  </p>
                </div>
                <button
                  onClick={() => { setLottieData(null); setOutput(null); setError(''); }}
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors shrink-0 ml-4"
                >
                  Change file
                </button>
              </div>

              {/* Output */}
              {output && (
                <div className="bg-card border border-border rounded-xl overflow-hidden">
                  <div style={{ background: config.bgColor }}>
                    <img src={output.url} alt="Output preview" className="w-full" />
                  </div>
                  <div className="px-4 py-3 border-t border-border space-y-3">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>{output.qualityLabel}</span>
                      <span className="font-medium text-foreground">{formatBytes(output.size)}</span>
                    </div>
                    <div className="flex gap-2">
                      <a
                        href={output.url}
                        download={output.filename}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-lg border border-border bg-background hover:bg-muted text-sm font-medium transition-colors"
                      >
                        <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                        Download
                      </a>
                      <a
                        href={output.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-lg border border-border bg-background hover:bg-muted text-sm font-medium transition-colors"
                      >
                        <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                        </svg>
                        Open in tab
                      </a>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Right column: settings */}
            <div className="bg-card border border-border rounded-xl p-5 space-y-5">
              <h2 className="font-heading font-semibold text-sm uppercase tracking-wide text-muted-foreground">Settings</h2>

              {/* Background */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Background</label>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    value={config.bgColor}
                    onChange={e => setConfig(p => ({ ...p, bgColor: e.target.value }))}
                    className="w-9 h-9 rounded-md border border-input cursor-pointer shrink-0"
                  />
                  <input
                    type="text"
                    value={config.bgColor}
                    onChange={e => setConfig(p => ({ ...p, bgColor: e.target.value }))}
                    className="flex-1 h-9 px-3 rounded-md border border-input bg-background text-sm font-mono focus:outline-none focus:ring-1 focus:ring-ring"
                    spellCheck={false}
                  />
                </div>
              </div>

              {/* Scale */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Scale</label>
                <div className="grid grid-cols-4 gap-1.5">
                  {([0.5, 1, 2, 4] as const).map(s => (
                    <button
                      key={s}
                      onClick={() => setConfig(p => ({ ...p, dpr: s }))}
                      className={`py-1.5 rounded-md text-sm font-medium transition-colors border ${
                        config.dpr === s
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'bg-background text-foreground border-border hover:border-accent/60'
                      }`}
                    >
                      {s}×
                    </button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">{lottieData.w * config.dpr} × {lottieData.h * config.dpr} px output</p>
              </div>

              {/* Quality */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Quality</label>
                <select
                  value={config.quality}
                  onChange={e => setConfig(p => ({ ...p, quality: e.target.value as Quality }))}
                  className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm focus:outline-none focus:ring-1 focus:ring-ring"
                >
                  <option value="lossless">Lossless — best quality, larger file</option>
                  <option value="high">High (q=95) — near-lossless</option>
                  <option value="medium">Medium (q=80) — balanced</option>
                  <option value="small">Small (q=60) — smallest file</option>
                </select>
              </div>

              {/* Loop + Fade out */}
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-sm font-medium">Loop</label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {([true, false] as const).map(v => (
                      <button key={String(v)} onClick={() => setConfig(p => ({ ...p, loop: v }))}
                        className={`py-1.5 rounded-md text-sm font-medium transition-colors border ${
                          config.loop === v
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'bg-background text-foreground border-border hover:border-accent/60'
                        }`}
                      >
                        {v ? 'Yes' : 'No'}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label className="text-sm font-medium">Fade out</label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {([true, false] as const).map(v => (
                      <button key={String(v)} onClick={() => setConfig(p => ({ ...p, fadeOut: v }))}
                        className={`py-1.5 rounded-md text-sm font-medium transition-colors border ${
                          config.fadeOut === v
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'bg-background text-foreground border-border hover:border-accent/60'
                        }`}
                      >
                        {v ? 'Yes' : 'No'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Duration */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Target duration</label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    value={durationInput}
                    onChange={e => setDurationInput(e.target.value)}
                    onBlur={commitDuration}
                    onKeyDown={e => e.key === 'Enter' && commitDuration()}
                    className="w-28 h-9 px-3 rounded-md border border-input bg-background text-sm focus:outline-none focus:ring-1 focus:ring-ring"
                  />
                  <span className="text-sm text-muted-foreground">sec</span>
                  {config.targetDuration !== naturalDur && (
                    <button
                      onClick={() => { setConfig(p => ({ ...p, targetDuration: naturalDur })); setDurationInput(String(naturalDur)); }}
                      className="ml-auto text-xs text-accent hover:underline"
                    >
                      Reset
                    </button>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {Math.round(outputFps)} fps output · original {naturalDur.toFixed(2)}s
                </p>
              </div>

              {/* Conversion memory */}
              <div className="border-t border-border pt-4 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">Conversion memory</span>
                  <span className={`font-medium ${memWarn ? 'text-amber-600' : 'text-muted-foreground'}`}>
                    ~{convMemMB >= 1000 ? `${(convMemMB / 1024).toFixed(1)} GB` : `${convMemMB.toFixed(0)} MB`}
                  </span>
                </div>
                {memWarn && (
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                    Large conversion — may be slow. Try reducing scale if it stalls.
                  </p>
                )}
              </div>

              {/* Error */}
              {error && (
                <div className="rounded-lg bg-destructive/5 border border-destructive/20 px-3 py-2.5 text-xs text-destructive">
                  {error}
                </div>
              )}

              {/* Progress */}
              {converting && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>{progress.stage}</span>
                    <span className="tabular-nums">{progress.total > 0 ? `${progress.frame} / ${progress.total}` : '…'}</span>
                  </div>
                  <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                    <div
                      className="h-full bg-accent rounded-full transition-all duration-100"
                      style={{ width: progress.total > 0 ? `${(progress.frame / progress.total) * 100}%` : '0%' }}
                    />
                  </div>
                </div>
              )}

              {/* Convert */}
              <button
                onClick={convert}
                disabled={!ffmpegReady || converting}
                className="w-full py-3 rounded-xl font-heading font-semibold text-sm bg-primary text-primary-foreground hover:bg-primary/90 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-150"
              >
                {converting ? 'Converting…' : ffmpegLoading ? 'Loading FFmpeg…' : 'Convert to WebP'}
              </button>
            </div>

          </div>
        )}
      </main>

      {/* Hidden rendering surfaces */}
      <div ref={captureDiv} style={{ position: 'fixed', top: -99999, left: -99999, overflow: 'hidden', pointerEvents: 'none' }} />
      <canvas ref={captureCanvas} style={{ display: 'none' }} />
    </div>
  );
}

import React, { useEffect, useState } from "react";
import { Check, Copy, Download, FileCode2, FolderTree, Loader2 } from "lucide-react";
import { FLUTTER_PROJECT_FILES, loadFlutterFileContent } from "../flutterProjectFiles";

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const FlutterCodeExplorer: React.FC = () => {
  const [selectedPath, setSelectedPath] = useState<string>(FLUTTER_PROJECT_FILES[3].path);
  const [copied, setCopied] = useState(false);
  const [zipping, setZipping] = useState(false);
  const [loaded, setLoaded] = useState<{ path: string; content: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const activeFile =
    FLUTTER_PROJECT_FILES.find((f) => f.path === selectedPath) ?? FLUTTER_PROJECT_FILES[0];
  const activeContent = loaded?.path === activeFile.path ? loaded.content : null;

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    loadFlutterFileContent(activeFile).then(
      (content) => {
        if (!cancelled) setLoaded({ path: activeFile.path, content });
      },
      (err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [activeFile]);

  const handleCopy = async () => {
    if (activeContent === null) return;
    await navigator.clipboard.writeText(activeContent);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const handleDownloadZip = async () => {
    if (zipping) return;
    setZipping(true);
    try {
      const [{ buildZipBlob }, contents] = await Promise.all([
        import("../utils/zipBuilder"),
        Promise.all(FLUTTER_PROJECT_FILES.map((f) => loadFlutterFileContent(f))),
      ]);
      const blob = buildZipBlob(
        FLUTTER_PROJECT_FILES.map((f, i) => ({ path: f.path, content: contents[i] })),
      );
      triggerDownload(blob, "sound_asset_flutter_studio.zip");
    } finally {
      setZipping(false);
    }
  };

  const handleDownloadSingle = () => {
    if (activeContent === null) return;
    const blob = new Blob([activeContent], { type: "text/plain;charset=utf-8" });
    triggerDownload(blob, activeFile.path.split("/").pop() ?? "source.txt");
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="bg-[#0F1521] border border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="max-w-3xl">
          <h2 className="text-base font-semibold text-slate-100">
            Generated Flutter Desktop + Rust WASAPI Project (`/flutter_app`)
          </h2>
          <p className="text-xs text-slate-400 mt-1 leading-relaxed">
            Because this AI Studio sandbox serves a browser preview on port 3000 without a Windows
            11 Flutter/Cargo compiler, the complete native desktop codebase has been written to{" "}
            <span className="font-mono text-slate-200">/flutter_app/</span>. Download the ZIP bundle
            below to build with{" "}
            <span className="font-mono text-cyan-300">flutter run -d windows</span>, or switch to
            the interactive DSP Workbench tab to test capture, segmentation, A/B synthesis, and
            exports in-browser.
          </p>
        </div>

        <button
          type="button"
          onClick={handleDownloadZip}
          disabled={zipping}
          className="px-4 py-2 text-xs font-semibold rounded-lg bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors whitespace-nowrap shrink-0 flex items-center gap-2 cursor-pointer"
        >
          {zipping ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Download className="w-4 h-4" />
          )}
          <span>
            Download Flutter + Rust{" "}
            <span className="font-medium text-slate-950/65 text-[11px]">(ZIP)</span>
          </span>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* File Tree */}
        <aside className="lg:col-span-4 bg-[#0F1521] border border-slate-800 rounded-xl p-3 flex flex-col gap-1">
          <div className="flex items-center gap-2 px-2 py-1.5 text-xs font-medium text-slate-400 border-b border-slate-800/80 mb-1">
            <FolderTree className="w-3.5 h-3.5 text-cyan-400" />
            <span>Project Files ({FLUTTER_PROJECT_FILES.length})</span>
          </div>
          {FLUTTER_PROJECT_FILES.map((file) => {
            const isSelected = file.path === activeFile.path;
            return (
              <button
                key={file.path}
                type="button"
                onClick={() => setSelectedPath(file.path)}
                className={`text-left px-3 py-2 rounded-lg transition-colors cursor-pointer flex flex-col gap-0.5 ${
                  isSelected
                    ? "bg-slate-800/90 text-cyan-300"
                    : "text-slate-300 hover:bg-slate-800/40"
                }`}
              >
                <div className="flex items-center gap-2 text-xs font-mono truncate">
                  <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{file.path.replace("flutter_app/", "")}</span>
                </div>
                <div className="text-[11px] text-slate-400 truncate pl-5">{file.summary}</div>
              </button>
            );
          })}
        </aside>

        {/* Source Viewer */}
        <div className="lg:col-span-8 bg-[#0B0F17] border border-slate-800 rounded-xl flex flex-col overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-4 bg-[#0F1521]">
            <div className="min-w-0">
              <div className="text-xs font-mono text-slate-200 truncate">{activeFile.path}</div>
              <div className="text-[11px] text-slate-400 truncate">{activeFile.summary}</div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleCopy}
                disabled={activeContent === null}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadSingle}
                disabled={activeContent === null}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Save File</span>
              </button>
            </div>
          </div>

          <pre className="p-4 text-xs font-mono text-slate-200 overflow-auto max-h-[620px] leading-relaxed">
            <code>
              {activeContent ??
                (loadError ? `Failed to load ${activeFile.path}: ${loadError}` : "Loading…")}
            </code>
          </pre>
        </div>
      </div>
    </div>
  );
};

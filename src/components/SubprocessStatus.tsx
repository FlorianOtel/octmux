import { Box, Text } from "ink";
import { useState, useEffect } from "react";

// circleHalves spinner (sindresorhus/cli-spinners) — 1-char. Stage 15.19: the frame tick is 250 ms
// (was 50 ms), so each live-area re-render is less frequent while a subprocess is shown.
const FRAMES = ["◐", "◓", "◑", "◒"] as const;
export const PROC_LINE_TICK_MS = 250;

// Stage 15.19: `paused` stops the frame tick while a modal owns the screen (app.tsx passes modalActive).
// The elapsed time is still computed on each render, so it is correct when the tick resumes.
function ProcLine({ label, startTime, paused }: { label: string; startTime: number; paused: boolean }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (paused) return;
    const id = setInterval(() => setTick(t => t + 1), PROC_LINE_TICK_MS);
    return () => clearInterval(id);
  }, [paused]);
  const elapsed = Math.floor((Date.now() - startTime) / 1000);
  const timer = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  return (
    <Text dimColor>{FRAMES[tick % FRAMES.length]} {label.padEnd(10)} {timer}</Text>
  );
}

export function SubprocessStatus({ thinking, tools, generating, paused = false }: { thinking: number | null; tools: number | null; generating: number | null; paused?: boolean }) {
  if (thinking === null && tools === null && generating === null) return null;
  return (
    <Box flexDirection="column">
      {thinking   !== null && <ProcLine label="thinking"   startTime={thinking}   paused={paused} />}
      {tools      !== null && <ProcLine label="tools"      startTime={tools}      paused={paused} />}
      {generating !== null && <ProcLine label="generating" startTime={generating} paused={paused} />}
    </Box>
  );
}

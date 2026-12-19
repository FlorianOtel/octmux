// Stage 15.19: which modals own the screen. While any of these is open, app.tsx pauses the
// periodic ticks (spinner, ProcLine elapsed timers), because every tick re-renders the live
// area and a re-render of a multiple-choice modal reads as flicker. The compacting modal is
// deliberately not part of this gate (see the Stage 15.19 log entry).
// Pure, no Ink or React imports, so the table test can use it directly.

export type ModalFlags = {
  permission: boolean;
  formActive: boolean;
  question: boolean;
  modelPicker: boolean;
  sessionPicker: boolean;
  rewindPicker: boolean;
};

/** True when at least one gated modal is open. */
export function isModalActive(flags: ModalFlags): boolean {
  return flags.permission
    || flags.formActive
    || flags.question
    || flags.modelPicker
    || flags.sessionPicker
    || flags.rewindPicker;
}

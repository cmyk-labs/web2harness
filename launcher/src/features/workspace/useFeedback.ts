import { useCallback, useRef, useState } from "react";

/** Localized notices are translated when shown, so a language switch also updates them. */
export type FeedbackText = string | { zh: string; en: string };
export type FeedbackNotice = { text: FeedbackText; id: number };

export function useFeedback() {
  const [notice, setNotice] = useState<FeedbackNotice | null>(null);
  const sequence = useRef(0);
  const show = useCallback(
    (text: FeedbackText) => setNotice(text ? { text, id: ++sequence.current } : null),
    [],
  );
  const dismiss = useCallback(
    (id: number) =>
      setNotice((current) => (current?.id === id ? null : current)),
    [],
  );
  return [notice, show, dismiss] as const;
}

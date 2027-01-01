import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";

export function SessionDetailsFrame({
  title = "Conversation details",
  subtitle,
  onClose,
  anchorRef,
  children,
}: {
  title?: string;
  subtitle?: string;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [anchorRef, onClose]);

  return (
    <div
      ref={panelRef}
      className="session-details session-details-menu"
      role="dialog"
      aria-modal="false"
      aria-labelledby="session-details-title"
    >
      <div className="session-details-head">
        <div>
          <h2 id="session-details-title">{title}</h2>
          {subtitle ? <p className="muted-copy">{subtitle}</p> : null}
        </div>
        <button type="button" className="icon-button" aria-label="Close details" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
      </div>
      <div className="session-details-body">{children}</div>
    </div>
  );
}

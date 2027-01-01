import { useEffect, type ReactNode } from "react";
import { X } from "lucide-react";

export function SessionDetailsFrame({
  title = "Conversation details",
  subtitle,
  onClose,
  children,
}: {
  title?: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop session-details-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal session-details"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-details-title"
        onClick={(event) => event.stopPropagation()}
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
    </div>
  );
}

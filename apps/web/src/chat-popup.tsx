import { MessageCircle, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  chatButtonSize,
  chatGesture,
  clampChatPosition,
  isKeyboardOpen,
  type Position,
} from "./chat-position.ts";

const positionKey = "tare-chat-position";
const keyStep = 20;
const ChatContext = createContext<() => void>(() => {});
const ChatOpenContext = createContext(true);
export const useOpenChat = () => useContext(ChatContext);
export const useChatOpen = () => useContext(ChatOpenContext);

export function ChatPopup({
  children,
  chat,
  requested,
}: {
  children?: ReactNode;
  chat: (open: boolean, close: () => void) => ReactNode;
  requested: boolean;
}) {
  const [open, setOpen] = useState(requested);
  const [mounted, setMounted] = useState(requested);
  const [hidden, setHidden] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);
  const [mobile, setMobile] = useState(() => window.innerWidth < 640);
  const [viewport, setViewport] = useState({
    top: 0,
    height: window.innerHeight,
  });
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const safeArea = useRef<HTMLDivElement>(null);
  const pointer = useRef<{
    x: number;
    y: number;
    position: Position;
    moved: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const keyboardPosition = useRef<Position | null>(null);
  const openChat = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const closeChat = useCallback(() => {
    setOpen(false);
    if (!hidden) requestAnimationFrame(() => button.current?.focus());
  }, [hidden]);
  const clamp = useCallback((next: Position): Position => {
    const insets = safeArea.current ? getComputedStyle(safeArea.current) : null;
    const top = Math.max(
      Number.parseFloat(insets?.paddingTop ?? "") || 0,
      window.visualViewport?.offsetTop ?? 0,
    );
    const right = Number.parseFloat(insets?.paddingRight ?? "") || 0;
    const bottomInset = Number.parseFloat(insets?.paddingBottom ?? "") || 0;
    const left = Number.parseFloat(insets?.paddingLeft ?? "") || 0;
    const bar = document.querySelector<HTMLElement>(".bottom-nav");
    const bottom = Math.min(
      bar?.getBoundingClientRect().top ?? window.innerHeight,
      window.innerHeight - bottomInset,
      (window.visualViewport?.offsetTop ?? 0) +
        (window.visualViewport?.height ?? window.innerHeight) -
        bottomInset,
    );
    return clampChatPosition(next, {
      width: window.innerWidth,
      top,
      right,
      bottom,
      left,
    });
  }, []);
  const move = useCallback(
    (next: Position, save: boolean) => {
      const safe = clamp(next);
      const keyboardOpen = isKeyboardOpen(
        window.innerHeight,
        window.visualViewport?.height ?? window.innerHeight,
      );
      setPosition((current) => {
        if (keyboardOpen && !keyboardPosition.current)
          keyboardPosition.current = current;
        return safe;
      });
      if (save && !keyboardOpen) {
        try {
          localStorage.setItem(positionKey, JSON.stringify(safe));
        } catch {
          /* Position is optional. */
        }
      }
    },
    [clamp],
  );
  useEffect(() => {
    let saved: Position | null = null;
    try {
      const value = JSON.parse(localStorage.getItem(positionKey) || "null");
      if (value && Number.isFinite(value.left) && Number.isFinite(value.top))
        saved = value;
    } catch {
      /* Position is optional. */
    }
    setPosition(
      saved ?? {
        left: window.innerWidth - chatButtonSize - 16,
        top: window.innerHeight,
      },
    );
    const resize = () => {
      if (
        !isKeyboardOpen(
          window.innerHeight,
          window.visualViewport?.height ?? window.innerHeight,
        ) &&
        keyboardPosition.current
      ) {
        setPosition(keyboardPosition.current);
        keyboardPosition.current = null;
      }
      setMobile(window.innerWidth < 640);
      setViewport({
        top: window.visualViewport?.offsetTop ?? 0,
        height: window.visualViewport?.height ?? window.innerHeight,
      });
    };
    resize();
    const observer = new ResizeObserver(resize);
    const bar = document.querySelector(".bottom-nav");
    if (bar) observer.observe(bar);
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("scroll", resize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("scroll", resize);
    };
  }, []);
  useEffect(() => {
    if (requested) openChat();
  }, [requested, openChat]);
  useEffect(() => {
    const main = document.querySelector("main");
    if (!main) return;
    const previousOverflow = document.body.style.overflow;
    main.inert = mobile && open;
    if (mobile && open) document.body.style.overflow = "hidden";
    return () => {
      main.inert = false;
      document.body.style.overflow = previousOverflow;
    };
  }, [mobile, open]);
  useEffect(() => {
    if (!open) return;
    const target = panel.current;
    const initial = window.matchMedia("(pointer: coarse)").matches
      ? target
      : (target?.querySelector<HTMLElement>('[aria-label="Message"]') ??
        target);
    initial?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const target = panel.current;
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeChat();
        return;
      }
      if (event.key !== "Tab" || !mobile || !target) return;
      const selector =
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
      const menu = document.querySelector<HTMLElement>(".chat-attach-menu");
      const items = [
        ...target.querySelectorAll<HTMLElement>(selector),
        ...(menu?.querySelectorAll<HTMLElement>(selector) ?? []),
      ].filter(
        (item) => item.tabIndex >= 0 && item.getClientRects().length > 0,
      );
      const first = items[0];
      const last = items.at(-1);
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === target)
      ) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [open, mobile, closeChat]);
  const displayed = position && clamp(position);
  return (
    <ChatContext.Provider value={openChat}>
      {children}
      <div ref={safeArea} className="chat-safe-area" aria-hidden="true" />
      {!hidden && displayed && (
        <div
          className="chat-button-wrap"
          style={{ ...displayed, visibility: open ? "hidden" : "visible" }}
        >
          <button
            ref={button}
            type="button"
            className="chat-button"
            aria-label="Open chat"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              suppressClick.current = false;
              event.currentTarget.setPointerCapture(event.pointerId);
              pointer.current = {
                x: event.clientX,
                y: event.clientY,
                position: displayed,
                moved: false,
              };
            }}
            onPointerMove={(event) => {
              const start = pointer.current;
              if (!start) return;
              const dx = event.clientX - start.x;
              const dy = event.clientY - start.y;
              start.moved = chatGesture(start, {
                x: event.clientX,
                y: event.clientY,
              }).moved;
              if (start.moved)
                move(
                  {
                    left: start.position.left + dx,
                    top: start.position.top + dy,
                  },
                  false,
                );
            }}
            onPointerUp={(event) => {
              const start = pointer.current;
              if (
                start &&
                !chatGesture(start, { x: event.clientX, y: event.clientY })
                  .opens
              ) {
                suppressClick.current = true;
                move(
                  {
                    left: start.position.left + event.clientX - start.x,
                    top: start.position.top + event.clientY - start.y,
                  },
                  true,
                );
              }
              pointer.current = null;
            }}
            onPointerCancel={() => {
              pointer.current = null;
            }}
            onClick={() => {
              if (suppressClick.current) suppressClick.current = false;
              else openChat();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ")
                suppressClick.current = false;
              if (event.altKey || event.ctrlKey || event.metaKey) return;
              const offsets: Record<string, Position> = {
                ArrowLeft: { left: -keyStep, top: 0 },
                ArrowRight: { left: keyStep, top: 0 },
                ArrowUp: { left: 0, top: -keyStep },
                ArrowDown: { left: 0, top: keyStep },
              };
              const offset = offsets[event.key];
              if (offset) {
                event.preventDefault();
                move(
                  {
                    left: displayed.left + offset.left,
                    top: displayed.top + offset.top,
                  },
                  true,
                );
              }
            }}
          >
            <MessageCircle aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Hide chat button"
            className="chat-hide"
            onClick={() => setHidden(true)}
          >
            <span>
              <X size={12} aria-hidden="true" />
            </span>
          </button>
        </div>
      )}
      {mounted &&
        createPortal(
          <>
            {mobile && (
              <div
                className="chat-overlay"
                hidden={!open}
                onClick={closeChat}
                aria-hidden="true"
              />
            )}
            <div
              className="chat-popup"
              hidden={!open}
              style={{ top: viewport.top, height: viewport.height }}
            >
              <div
                ref={panel}
                className="chat-panel"
                role="dialog"
                aria-label="Chat"
                aria-modal={mobile || undefined}
                tabIndex={-1}
              >
                <header className="chat-header">
                  <span>Chat</span>
                  <button
                    type="button"
                    aria-label="Close chat"
                    onClick={closeChat}
                  >
                    <X aria-hidden="true" />
                  </button>
                </header>
                <ChatOpenContext.Provider value={open}>
                  {chat(open, closeChat)}
                </ChatOpenContext.Provider>
              </div>
            </div>
          </>,
          document.body,
        )}
    </ChatContext.Provider>
  );
}

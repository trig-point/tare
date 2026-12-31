import { MessageCircle, X } from "lucide-react";
import { Dialog } from "radix-ui";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  chatButtonSize,
  chatGesture,
  clampChatPosition,
  type Position,
} from "./chat-position.ts";

const positionKey = "tare-chat-position";
const keyStep = 20;
const ChatContext = createContext<() => void>(() => {});
export const useOpenChat = () => useContext(ChatContext);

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
  const safeArea = useRef<HTMLDivElement>(null);
  const pointer = useRef<{
    x: number;
    y: number;
    position: Position;
    moved: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const openChat = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const closeChat = () => {
    setOpen(false);
    if (!hidden) requestAnimationFrame(() => button.current?.focus());
  };
  const clamp = useCallback((next: Position): Position => {
    const insets = safeArea.current ? getComputedStyle(safeArea.current) : null;
    const top = Number.parseFloat(insets?.paddingTop ?? "") || 0;
    const right = Number.parseFloat(insets?.paddingRight ?? "") || 0;
    const bottomInset = Number.parseFloat(insets?.paddingBottom ?? "") || 0;
    const left = Number.parseFloat(insets?.paddingLeft ?? "") || 0;
    const bar = document.querySelector<HTMLElement>(".bottom-nav");
    const bottom = Math.min(
      bar?.getBoundingClientRect().top ?? window.innerHeight,
      window.innerHeight - bottomInset,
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
      setPosition(safe);
      if (save) {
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
    move(
      saved ?? {
        left: window.innerWidth - chatButtonSize - 16,
        top: window.innerHeight,
      },
      false,
    );
    const resize = () => {
      setMobile(window.innerWidth < 640);
      setViewport({
        top: window.visualViewport?.offsetTop ?? 0,
        height: window.visualViewport?.height ?? window.innerHeight,
      });
      setPosition((current) => current && clamp(current));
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
  }, [clamp, move]);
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
  return (
    <ChatContext.Provider value={openChat}>
      {children}
      <div ref={safeArea} className="chat-safe-area" aria-hidden="true" />
      {!hidden && position && (
        <div
          className="chat-button-wrap"
          style={{ ...position, visibility: open ? "hidden" : "visible" }}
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
                position,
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
                    left: position.left + offset.left,
                    top: position.top + offset.top,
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
      {mounted && (
        <Dialog.Root
          open={open}
          onOpenChange={(next) => (next ? openChat() : closeChat())}
          modal={false}
        >
          <Dialog.Portal forceMount>
            {mobile && (
              <div
                className="chat-overlay"
                hidden={!open}
                onClick={closeChat}
                aria-hidden="true"
              />
            )}
            <Dialog.Content
              forceMount
              className="chat-popup"
              hidden={!open}
              aria-modal={mobile || undefined}
              aria-describedby={undefined}
              style={{ top: viewport.top, height: viewport.height }}
              onCloseAutoFocus={(event) => event.preventDefault()}
              onInteractOutside={(event) => event.preventDefault()}
            >
              <div className="chat-panel">
                <header className="chat-header">
                  <Dialog.Title>Chat</Dialog.Title>
                  <Dialog.Close aria-label="Close chat">
                    <X aria-hidden="true" />
                  </Dialog.Close>
                </header>
                {chat(open, closeChat)}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </ChatContext.Provider>
  );
}

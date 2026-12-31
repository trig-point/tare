import { continueText } from "./agent-chat-api.ts";
import { Button } from "./shared/ui/index.ts";

export function ContinueButton({
  busy,
  send,
}: {
  busy: boolean;
  send: (text: string) => void;
}) {
  return (
    <div>
      <Button type="button" disabled={busy} onClick={() => send(continueText)}>
        Continue
      </Button>
    </div>
  );
}

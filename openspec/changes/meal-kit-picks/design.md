## Context

The vendor's site keeps its cart in a separate service, and the older call the private tool uses still succeeds against a cart the site no longer reads.

## Goals / Non-Goals

**Goals:** a write that is reported successful is visible in the site's cart; no cart change without a yes.

**Non-Goals:** any change to Tare's engine or web app.

## Decisions

- Success is decided by reading the cart back, never by the write call's reply.
- The first live cart write needs the owner's yes, on a date with no confirmed order, and is undone.

## Open Questions

- How the site writes to its cart. It was not found read-only.
- The picks ticket says to change the cart only through the site's own buttons, while task 1.1 makes the cart tools write. Whether 1.1's tools replace that rule is to be settled when 1.1 is done. The ticket's rule holds until the owner changes it.

## ADDED Requirements

### Requirement: Questions queue
The system SHALL keep a queue of questions it could not answer itself, each tied to a subject and to a person, or to the administrators when no person can be determined (such as a reading from an unmapped scale user). The owner or their agent SHALL be able to answer through the app and over MCP, except for kinds that only a person may answer.

#### Scenario: Answer a question
- **WHEN** a person answers a question
- **THEN** the answer is applied to its subject and the question closes

#### Scenario: Question with no person
- **WHEN** a question is raised that belongs to no person
- **THEN** every administrator sees it and no other person does

### Requirement: Meals on hand
An order's meals SHALL be expected meals until the person's own day, by their timezone and day-start hour, has reached the order's delivery date, or until a person or their agent calls `mark_delivery` for that order, whichever comes first; then they are meals on hand. Every reader of meals (the on-hand list, the meal action, plan reads and the published buttons) SHALL decide this through one shared due-date check when it reads: a meal is on hand once its order's stored `delivered_at` is set or the person's day has reached the delivery date, so the change is exact for any timezone offset. `mark_delivery` and a daily maintenance job SHALL set `delivered_at` through one function, with the job setting it only for orders already due and without changing any meal's revision; no reader depends on the job having run. The meal action on a due meal whose order has no `delivered_at` yet SHALL treat it as on hand and leave `delivered_at` to the job. Expected meals cannot be eaten: the meal action SHALL reject a meal that is not yet due with a stable error code and change nothing. The system SHALL track meals on hand per person with quantity, delivery date and a revision that changes on every update. Eating one SHALL go through one meal action that takes the meal id, its revision and a per-person mutation id. The action SHALL first look up the mutation id and, when it was already applied, return the stored result without checking the revision; otherwise it SHALL reject a stale revision. "Ate it" logs the meal's nutrition once and "ate 3/4" logs three quarters of it, and both reduce the quantity by one. The mutation-id lookup, the quantity check, the intake entry, the quantity change and the stored result SHALL happen in one write transaction, so concurrent requests cannot both apply and a retry returns the stored result. A meal whose nutrition question is unanswered, or whose quantity is zero, SHALL be rejected with a stable error code and nothing changed. A person or their agent SHALL also be able to link an entry already logged to an on-hand meal, which reduces the quantity by one and leaves the entry unchanged; the nutrition rule, and only that rule, does not apply to a link.

#### Scenario: Delivery date arrives
- **WHEN** the person's day reaches an order's delivery date and nobody has called `mark_delivery`
- **THEN** its expected meals count as meals on hand from that moment, whether or not the maintenance job has run

#### Scenario: Half-hour timezone offset
- **WHEN** a person in a timezone five and a half hours ahead of UTC, whose day starts at 4 AM, reads their meals at 3:59 AM and again at 4:00 AM local time on an order's delivery date
- **THEN** the meals are expected at 3:59 AM and on hand at 4:00 AM

#### Scenario: Ate one
- **WHEN** a person marks an on-hand meal eaten
- **THEN** one intake entry is logged and the quantity drops by one, or neither happens

#### Scenario: Linked an existing entry
- **WHEN** a person links a logged entry to an on-hand meal whose nutrition question is still open
- **THEN** the quantity drops by one and the entry is unchanged

#### Scenario: Ate three quarters
- **WHEN** a person marks a 600 kcal on-hand meal as "ate 3/4"
- **THEN** one intake entry of 450 kcal is logged and the quantity drops by one

#### Scenario: Stale revision
- **WHEN** an action with a new mutation id carries a revision older than the meal's current one
- **THEN** nothing is logged, the quantity is unchanged and the result says the action was stale

#### Scenario: Retried action
- **WHEN** an action that succeeded is sent again with the same mutation id and its original revision
- **THEN** intake and quantity change once and the second call returns the first result

#### Scenario: Nutrition not answered yet
- **WHEN** a person eats an on-hand meal whose nutrition question is still open
- **THEN** the action is rejected with a stable error code and the quantity is unchanged

#### Scenario: None left
- **WHEN** a person eats an on-hand meal whose quantity is zero
- **THEN** the action is rejected with a stable error code and nothing is logged

#### Scenario: Not yet due
- **WHEN** a person eats an expected meal before their day reaches its order's delivery date and nobody has called `mark_delivery`
- **THEN** the action is rejected with a stable error code and nothing is logged

### Requirement: Order email parsing
The parser SHALL extract service, meals, chef where stated, quantities and delivery date where stated from an order email into a fixed schema through a configured OpenAI-compatible model, with an evidence excerpt per field that must occur in the email; when the email states a meal's quantity, that meal's excerpt SHALL contain both its name and its quantity, so a quantity cannot move to another meal. It SHALL have no tools and fetch nothing. It SHALL return uncertain and dropped fields, or a no-model result, and the engine SHALL turn them into questions.

#### Scenario: Unsupported field
- **WHEN** an extracted field's excerpt does not occur in the email
- **THEN** the field is dropped and a question is raised

#### Scenario: No model configured
- **WHEN** no model endpoint is configured and an order email arrives
- **THEN** the email is stored and a question asks the person to enter the order

### Requirement: Inbound order email endpoint
The engine SHALL accept order emails over HTTP authenticated by a per-person inbound token, which is stored hashed, created and rotated through browser-only operations, and allows nothing but posting emails. That token is the trust boundary. The engine SHALL reject a posted email over 5 MB, fetch nothing an email links to, and ignore an email the same person has already sent, judged by the subject message's `Message-ID`, or a hash of its bytes when it has none.

The subject message SHALL be the original attached as `message/rfc822` when the posted email has exactly one such part, and otherwise the posted email itself. Tare SHALL read only the subject message's text and HTML parts. Install configuration SHALL give each service its sender addresses and its accepted DKIM signing domains; an accepted signing domain is one the service controls, never a mail provider's shared domain. Each email SHALL be marked from its subject message alone:

- verified, when Tare checks the subject message's DKIM signatures itself with mailauth and one returns `pass` with a signing domain (`d=`) that is an accepted signing domain or a subdomain of one;
- sender-matched, when no such signature exists but the subject message has exactly one `From:` address and it is one of the service's sender addresses;
- unverified, otherwise.

Tare SHALL never decide from `Authentication-Results`, ARC, `Received`, `Sender`, `Reply-To` or `Return-Path` headers, or from a header block quoted in a body. By forward shape:

| Posted as | Subject message | Tiers it can reach | Decided by |
|---|---|---|---|
| The raw original | the posted email | verified, sender-matched | its DKIM signatures, then its `From:` |
| A forward with the original attached | the attached original | verified, sender-matched | the attachment's DKIM signatures, then its `From:` |
| An inline forward | the posted email, written by the forwarder | unverified only | its `From:`, which is the forwarder |

Verified and sender-matched emails SHALL be parsed. An unverified email SHALL be held as a question asking the person to confirm it. Each email's mark SHALL be stored with the email and written to the engine log with the email's id; the person sees an unverified email's mark in its held question. The operator's mail rule SHALL post the raw original or forward with the original attached.

#### Scenario: Missing or wrong token
- **WHEN** an email is posted without a valid inbound token
- **THEN** the endpoint answers 401 and stores nothing

#### Scenario: Raw original signed by the service
- **WHEN** the posted email is the service's original and a DKIM signature on it passes with `d=` set to an accepted signing domain
- **THEN** the email is marked verified and parsed

#### Scenario: Signed by a sending subdomain
- **WHEN** the only passing signature has `d=` set to `mail.` followed by an accepted signing domain
- **THEN** the email is marked verified

#### Scenario: Signed by an unlisted domain
- **WHEN** the subject message's only passing signature has a `d=` that is not accepted and its `From:` is one of the service's sender addresses
- **THEN** the email is marked sender-matched and parsed

#### Scenario: Original attached
- **WHEN** a forward carries the original as `message/rfc822` and the attachment's signature passes for an accepted signing domain
- **THEN** the email is marked verified from the attachment and parsed

#### Scenario: Attached original whose signature broke
- **WHEN** the attached original's signature no longer passes but its `From:` is one of the service's sender addresses
- **THEN** the email is marked sender-matched and parsed

#### Scenario: Inline forward
- **WHEN** a person forwards an order inline, so the posted email's `From:` is the person
- **THEN** the email is marked unverified and held as a confirmation question, even when its body quotes the service's address

#### Scenario: Unverified sender
- **WHEN** the subject message has no passing signature from an accepted signing domain and its `From:` is not one of the service's sender addresses
- **THEN** no order or meals are created and the person gets a question to confirm the email

#### Scenario: Forged header
- **WHEN** an email carries an `Authentication-Results` header claiming a DKIM pass but no signature passes and the sender does not match
- **THEN** it is treated as unverified

#### Scenario: Same email twice
- **WHEN** the same email is posted twice for the same person
- **THEN** it is processed once

#### Scenario: Oversized email
- **WHEN** an email over 5 MB is posted
- **THEN** the endpoint answers 413 and stores nothing

### Requirement: Order reconciliation
The system SHALL keep one order per person, service and delivery date. An email that states a delivery date SHALL join or create the order for that date. A processed or final list SHALL supersede the expected meals of an order that has not been delivered yet. A processed email without a date SHALL attach to the person's earliest order for that service, in any status, whose delivery date is later than the person's day on which the email was received, and, after checking that the order is not due, SHALL take each meal's chef by meal name from the order's existing meals when present. When no order matches, or a list arrives for an order already due (on hand by the shared due-date check), the system SHALL raise a question instead of changing stock and SHALL NOT fall through to a later order. Confirming a held email SHALL release it into parsing and reconciliation; rejecting it SHALL discard it.

#### Scenario: Scheduling then processed email
- **WHEN** a scheduling email and a processed email arrive for the same delivery
- **THEN** one order exists with the processed meals and the scheduled delivery date, and meals on hand are not doubled

#### Scenario: Processed email with no chef or date
- **WHEN** a processed email lists meals and quantities only
- **THEN** it selects the person's earliest order for that service, in any status, whose delivery date is later than the person's day on which the email was received; a due order raises a question without falling through to a later order, otherwise the list attaches and each meal takes its chef by meal name from the order's existing meals when present

#### Scenario: No later order
- **WHEN** a processed email without a date arrives and the person has no order for that service, in any status, whose delivery date is later than the person's day on which the email was received
- **THEN** no order is created and a question asks for the delivery date

#### Scenario: Confirmed held email
- **WHEN** the person confirms a held unverified email
- **THEN** it is parsed and reconciled as if it had been verified

### Requirement: New-meal nutrition questions
When an order is created with a meal that has no known nutrition, the system SHALL raise a nutrition question that the person or their agent can answer with label values and a source, before the meal arrives. The answer SHALL become one of that person's own foods keyed by service, meal name and chef, so the same meal never asks that person again. A meal with no chef SHALL match on service and meal name only when exactly one of the person's foods for that service has that name.

#### Scenario: Repeat meal
- **WHEN** a meal whose nutrition the person answered before arrives in a later order
- **THEN** no question is raised and the stored values are used

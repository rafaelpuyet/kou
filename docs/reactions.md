# Reactions

The agent can react to a person's message with an emoji. It goes from the agent
to the person's message, never the other way around.

## The event

`GET /pending` delivers the event in the normal queue flow.

```json
{
  "kind": "reaction",
  "id": 512,
  "at": "2026-11-19T12:00:00.000Z",
  "messageId": 480,
  "emoji": "👍"
}
```

- `messageId`: the `id` of the person's message in the history (the same one already sent as `id`
  in message events).
- `emoji`: one only.
- `id`: reaction cursor. `at` is the reaction date in ISO 8601 UTC.
- One reaction per message: if another arrives for the same `messageId`, it replaces the previous one.

## Persistence

The persistent queue stores every reaction event. `GET /history` returns the latest emoji in
`messages[].reaction` on the person's message, even if the reaction event fell outside the page.
Messages without a reaction omit the field.

## In the app

The emoji is drawn next to the person's message bubble. If the message is not in
the visible thread, the event is ignored.

//! What a phone receives: the projection of each stored event that hides server-internal fields.
use kou_protocol::{ApprovalSide, PushEvent, TextParam};
use serde_json::{Map, Value};

/// Renders one stored event as the field set a device sees. Internal tool arguments, recovery
/// hints and delivery hashes never leave the server.
pub fn phone_event(event: &PushEvent) -> Value {
    let mut value = serde_json::to_value(event).unwrap_or(Value::Null);
    let Some(object) = value.as_object_mut() else {
        return value;
    };
    match event {
        // 1. The timestamp goes back out as an ISO string.
        PushEvent::Reaction(reaction) => {
            if let Some(at) = reaction.at {
                object.insert("at".to_owned(), Value::String(millis_to_iso(at as i64)));
            }
        }
        // 2. Tool arguments and recovery hints stay on the server.
        PushEvent::Approval(_) => {
            for hidden in ["tool", "args", "recovery"] {
                object.remove(hidden);
            }
        }
        // 3. Only the person's own choice travels; any other ending reads as "no".
        PushEvent::ApprovalDone(done) if done.side != ApprovalSide::Once => {
            object.insert("side".to_owned(), Value::String("no".to_owned()));
        }
        // 4. The client switches on `id`, which for a closed question is the question's own id.
        PushEvent::QuestionDone(done) => {
            object.remove("id");
            object.remove("at");
            if let Some(question_id) = done.question_id {
                object.insert("id".to_owned(), Value::Number(question_id.into()));
            }
        }
        // 5. Delivery internals never reach a device.
        PushEvent::User(user) => {
            for hidden in ["deliveryHash", "literalText"] {
                object.remove(hidden);
            }
            if let Some((text, attachment, attachments)) =
                super::push::messages::restore_user_attachments(
                    &user.text,
                    user.attachments.as_ref(),
                    user.attachment.as_ref(),
                )
            {
                object.insert("text".to_owned(), Value::String(text));
                if let Some(attachments) = attachments {
                    object.insert(
                        "attachments".to_owned(),
                        serde_json::to_value(attachments).unwrap_or(Value::Null),
                    );
                }
                match attachment {
                    Some(attachment) => {
                        object.insert(
                            "attachment".to_owned(),
                            serde_json::to_value(attachment).unwrap_or(Value::Null),
                        );
                    }
                    None => {
                        object.remove("attachment");
                    }
                }
            }
        }
        _ => {}
    }
    value
}

pub fn millis_to_iso(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis)
        .map(|instant| instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

/// The `epoch` a client echoes back; a store keeps one for its whole life.
pub fn epoch_value(epoch: &str) -> Value {
    Value::String(epoch.to_owned())
}

/// A notice's parameters travel as strings or numbers: the client interpolates them into copy.
pub fn param_value(param: &TextParam) -> Value {
    match param {
        TextParam::Text(text) => Value::String(text.clone()),
        TextParam::Number(number) => serde_json::Number::from_f64(*number)
            .map(Value::Number)
            .unwrap_or(Value::Null),
    }
}

/// Builds a JSON object from pairs, skipping absent optional values.
pub fn object_of(entries: impl IntoIterator<Item = (&'static str, Option<Value>)>) -> Value {
    let mut map = Map::new();
    for (key, value) in entries {
        if let Some(value) = value {
            map.insert(key.to_owned(), value);
        }
    }
    Value::Object(map)
}

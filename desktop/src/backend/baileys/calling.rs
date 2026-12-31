//! Live calls belong to the bridge. The desktop presents its call state and
//! JPEG previews and sends back opaque ids for the devices it lists.

use super::*;
use crate::calls::{
    self, AudioDevice, CallOutcome, CallPhase, CallUpdate, CameraDevice, DeviceKind, DeviceList,
    GroupCall, LostDevice, Participant,
};
use crate::model::{CALL_ENTRY_PREFIX, CALL_LINK_CHAT, CallDirection, Content, Message};
use crate::settings::DevicePreferences;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::collections::VecDeque;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Instant as CallInstant;

mod history;

pub(super) fn persist(
    archive: &Archive,
    value: &Value,
) -> crate::archive::Result<Option<Vec<Event>>> {
    history::persist(archive, value)
}

const CALL_LOG_SESSION: u64 = 0;
const RECENT_CALLS: usize = 64;
const MAX_FRAME_BASE64: usize = 1024 * 1024;
const MAX_FRAME_SIDE: u32 = 1280;

#[derive(Default)]
pub(super) struct State {
    current: Option<LiveCall>,
    recent: VecDeque<String>,
    devices: DeviceList,
    devices_requested: bool,
    devices_pending: bool,
    refresh_on_connect: bool,
    preferred: DevicePreferences,
}

struct LiveCall {
    id: Option<String>,
    update: CallUpdate,
    cancel: Option<Arc<AtomicBool>>,
    stop: Option<Stop>,
    timestamp: i64,
    preferred: DevicePreferences,
    joined_peak: Option<u32>,
}

#[derive(Clone, Copy)]
struct Stop {
    method: &'static str,
    sent: bool,
}

impl LiveCall {
    fn new(update: CallUpdate) -> Self {
        Self {
            id: None,
            update,
            cancel: None,
            stop: None,
            timestamp: now(),
            preferred: DevicePreferences::default(),
            joined_peak: None,
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|cancel| cancel.load(Ordering::Relaxed))
    }

    fn stop(&mut self, method: &'static str) {
        self.stop.get_or_insert(Stop {
            method,
            sent: false,
        });
    }
}

pub(super) enum Pending {
    Devices,
    Start(u64),
    Answer(u64),
    Stop(u64),
    Control(u64),
}

pub(super) fn command(
    w: &mut Worker<'_>,
    bridge: &mut Bridge,
    cmd: Command,
) -> crate::archive::Result<Option<Command>> {
    match cmd {
        Command::StartCall {
            chat,
            video,
            generation,
            cancel,
        } => {
            let kind = ChatKind::from_id(&chat);
            let mut update = CallUpdate::placing(generation, chat.clone(), video);
            if kind == ChatKind::Group {
                update.group = Some(GroupCall::default());
            }
            if matches!(kind, ChatKind::Direct | ChatKind::Group) && w.me.as_ref() != Some(&chat) {
                start(
                    w,
                    bridge,
                    update,
                    cancel,
                    "call",
                    json!({ "chat": chat, "video": video }),
                );
            } else {
                publish(w, update.not_placed());
            }
        }
        Command::JoinCallLink {
            token,
            video,
            generation,
            cancel,
        } => {
            let mut update = CallUpdate::placing(generation, String::new(), video);
            update.group = Some(GroupCall {
                link: true,
                ..GroupCall::default()
            });
            if let Some(link) = join_url(&token, video) {
                start(
                    w,
                    bridge,
                    update,
                    cancel,
                    "joinCall",
                    json!({ "link": link, "video": video }),
                );
            } else {
                publish(w, update.not_placed());
            }
        }
        Command::AnswerCall => {
            if let Some(call) = &mut w.calling.current
                && call.update.phase == CallPhase::Incoming
                && call.stop.is_none()
                && let Some(id) = &call.id
            {
                call.preferred = w.calling.preferred.clone();
                ask(
                    bridge,
                    "answer",
                    json!({ "id": id, "video": call.update.video, "devices": choices(&call.preferred) }),
                    Pending::Answer(call.update.generation),
                );
            }
        }
        Command::DeclineCall | Command::HangupCall => {
            if let Some(call) = &mut w.calling.current {
                if matches!(cmd, Command::HangupCall) {
                    call.stop("hangup");
                } else if call.update.phase == CallPhase::Incoming {
                    call.stop("decline");
                }
            }
        }
        Command::SetCallMuted(muted) => {
            control(w, bridge, "callMute", json!({ "muted": muted }));
        }
        Command::SetCallCamera(on) => {
            control(w, bridge, "callVideo", json!({ "on": on }));
        }
        Command::SetCallSpeakerMuted(muted) => {
            control(w, bridge, "callSpeakerMute", json!({ "muted": muted }));
        }
        Command::SetCallMicrophone(device) => {
            control(
                w,
                bridge,
                "callDevice",
                json!({ "kind": "microphone", "device": device }),
            );
        }
        Command::SetCallSpeaker(device) => {
            control(
                w,
                bridge,
                "callDevice",
                json!({ "kind": "speaker", "device": device }),
            );
        }
        Command::SetCallCameraDevice(device) => {
            control(
                w,
                bridge,
                "callDevice",
                json!({ "kind": "camera", "device": device }),
            );
        }
        Command::RefreshCallDevices => request_devices(w, bridge),
        other => return local_command(w, other),
    }
    flush(w, bridge);
    Ok(None)
}

/// The history and device-picker snapshot are available without a bridge.
pub(super) fn local_command(
    w: &mut Worker<'_>,
    cmd: Command,
) -> crate::archive::Result<Option<Command>> {
    match cmd {
        Command::RefreshCallDevices if !w.link.is_connected() => {
            w.calling.devices_requested = false;
            w.calling.refresh_on_connect = true;
            publish_devices(w);
        }
        Command::SetPreferredDevices(preferred) => w.calling.preferred = preferred,
        Command::LoadCallLog => publish_log(w)?,
        Command::ClearCallLog { through, session } => {
            if session != CALL_LOG_SESSION || w.archive.clear_call_log(through).is_err() {
                w.ui.emit(Event::CallLogClearFailed);
            } else {
                publish_log(w)?;
            }
        }
        other => return Ok(Some(other)),
    }
    Ok(None)
}

fn start(
    w: &mut Worker<'_>,
    bridge: &mut Bridge,
    update: CallUpdate,
    cancel: Arc<AtomicBool>,
    method: &str,
    mut params: Value,
) {
    if cancel.load(Ordering::Relaxed) || w.calling.current.is_some() {
        publish(w, update.not_placed());
        return;
    }
    let generation = update.generation;
    let mut call = LiveCall::new(update);
    call.cancel = Some(cancel);
    call.preferred = w.calling.preferred.clone();
    params["devices"] = choices(&call.preferred);
    w.calling.current = Some(call);
    publish_devices(w);
    ask(bridge, method, params, Pending::Start(generation));
}

fn join_url(token: &str, video: bool) -> Option<String> {
    let media = if video { "video" } else { "voice" };
    let link = format!("https://call.whatsapp.com/{media}/{token}");
    let (parsed, _) = crate::safety::call_link(&link)?;
    (parsed == token).then_some(link)
}

fn choices(preferred: &DevicePreferences) -> Value {
    json!({
        "microphone": preferred.microphone,
        "speaker": preferred.speaker,
        "camera": preferred.camera,
    })
}

fn control(w: &Worker<'_>, bridge: &mut Bridge, method: &str, mut params: Value) {
    if let Some(call) = &w.calling.current
        && (call.update.phase.is_connected()
            || (method == "callDevice"
                && matches!(call.update.phase, CallPhase::Dialing | CallPhase::Ringing)))
        && call.stop.is_none()
        && let Some(id) = &call.id
    {
        params["id"] = json!(id);
        ask(
            bridge,
            method,
            params,
            Pending::Control(call.update.generation),
        );
    }
}

fn ask(bridge: &mut Bridge, method: &str, params: Value, pending: Pending) {
    bridge.ask(method, params, Request::Calling(Box::new(pending)));
}

/// After a call event or reply, the bridge may have just handed us the id of a
/// call the user already dismissed. Issue its deferred hangup exactly once.
pub(super) fn flush(w: &mut Worker<'_>, bridge: &mut Bridge) {
    if !w.link.is_connected() {
        return;
    }
    if !w.calling.devices_requested && (w.calling.refresh_on_connect || w.calling.current.is_some())
    {
        request_devices(w, bridge);
    }
    let Some(call) = &mut w.calling.current else {
        return;
    };
    if call.cancelled() {
        call.stop("hangup");
    }
    if let (Some(id), Some(stop)) = (&call.id, &mut call.stop)
        && !stop.sent
    {
        stop.sent = true;
        ask(
            bridge,
            stop.method,
            json!({ "id": id }),
            Pending::Stop(call.update.generation),
        );
    }
}

pub(super) fn response(
    w: &mut Worker<'_>,
    pending: Pending,
    value: &Value,
) -> crate::archive::Result<()> {
    let ok = value.get("ok").filter(|v| **v != Value::Bool(false));
    let generation = match pending {
        Pending::Devices => {
            w.calling.devices_pending = false;
            if let Some(devices) = ok.and_then(parse_device_list) {
                w.calling.devices = devices;
                publish_devices(w);
            }
            return Ok(());
        }
        Pending::Start(generation)
        | Pending::Answer(generation)
        | Pending::Stop(generation)
        | Pending::Control(generation) => generation,
    };
    let Some(call) = w
        .calling
        .current
        .as_mut()
        .filter(|call| call.update.generation == generation)
    else {
        return Ok(());
    };
    if matches!(pending, Pending::Start(_)) {
        if let Some(id) = ok
            .and_then(|result| result["id"].as_str())
            .filter(|id| !id.is_empty())
        {
            call.id.get_or_insert_with(|| id.to_owned());
        } else if call.id.is_none() {
            let update = call.update.clone().not_placed();
            let cancelled = call.cancelled() || call.stop.is_some();
            w.calling.current = None;
            if !cancelled {
                publish(w, update);
                report_error(w, value);
            }
        }
    } else if ok.is_none() {
        if matches!(pending, Pending::Answer(_))
            && call.update.phase == CallPhase::Incoming
            && call.stop.is_none()
        {
            // A failed media preflight can leave the bridge offer ringing.
            // Close it as the desktop's Answer action cannot be retried.
            let update = call.update.clone().not_placed();
            call.stop("decline");
            publish(w, update);
        }
        report_error(w, value);
    }
    Ok(())
}

fn request_devices(w: &mut Worker<'_>, bridge: &mut Bridge) {
    if !w.calling.devices_pending {
        w.calling.devices_pending = true;
        w.calling.devices_requested = true;
        w.calling.refresh_on_connect = false;
        ask(bridge, "callDevices", json!({}), Pending::Devices);
    }
}

fn publish_devices(w: &Worker<'_>) {
    w.ui.emit(Event::CallDevices(Box::new(w.calling.devices.clone())));
}

fn parse_device_list(value: &Value) -> Option<DeviceList> {
    let pairs = |key| {
        value[key].as_array().map(|list| {
            list.iter().filter_map(|device| {
                Some((
                    device["id"].as_str()?.to_owned(),
                    device["label"].as_str()?.to_owned(),
                ))
            })
        })
    };
    let microphones = pairs("microphones")?
        .map(|(id, label)| AudioDevice { id, label })
        .collect();
    let speakers = pairs("speakers")?
        .map(|(id, label)| AudioDevice { id, label })
        .collect();
    let cameras = pairs("cameras")?
        .map(|(id, label)| CameraDevice { id, label })
        .collect();
    Some(DeviceList {
        microphones,
        speakers,
        cameras,
    })
}

fn report_error(w: &Worker<'_>, value: &Value) {
    let reason = value["error"].as_str().filter(|text| !text.is_empty());
    w.ui.emit(Event::Error(match reason {
        Some(reason) => reason.chars().take(500).collect(),
        None => gettext(w.locale, "WhatsApp connection lost.").into_owned(),
    }));
}

pub(super) fn event(w: &mut Worker<'_>, value: &Value) {
    if !w.link.is_connected() {
        return;
    }
    match value["event"].as_str() {
        Some("call") => update_call(w, &value["call"]),
        Some("callVideo") => video_frame(w, value),
        _ => {}
    }
}

fn update_call(w: &mut Worker<'_>, info: &Value) {
    let Some(id) = info["id"].as_str().filter(|id| !id.is_empty()) else {
        return;
    };
    if w.calling.recent.iter().any(|seen| seen == id) {
        return;
    }
    let chat = info["chat"].as_str().unwrap_or_default();
    let group = info["group"] == true;
    let direction = match info["direction"].as_str() {
        Some("incoming") => CallDirection::Incoming,
        Some("outgoing") => CallDirection::Outgoing,
        _ => return,
    };
    let Some(phase) = phase(info, direction) else {
        return;
    };
    let link = direction == CallDirection::Outgoing && group && chat.is_empty();
    let seen = w.calling.current.as_ref().is_some_and(|call| {
        call.id.as_deref() == Some(id)
            || (call.id.is_none()
                && direction == CallDirection::Outgoing
                && call.update.chat == chat
                && call.update.group.as_ref().is_some_and(|group| group.link) == link)
    });
    if !seen {
        if direction != CallDirection::Incoming {
            return;
        }
        let mut update = CallUpdate::placing(calls::next_generation(), chat.to_owned(), false);
        update.direction = direction;
        if phase == CallPhase::Ended {
            // The bridge can deliver a missed-call notice without first ringing.
            let mut call = LiveCall::new(update);
            call.id = Some(id.to_owned());
            apply_info(&mut call.update, info, phase, group);
            finish(w, call, false);
            return;
        }
        if phase != CallPhase::Incoming
            || w.calling
                .current
                .as_ref()
                .is_some_and(|call| call.id.is_some())
        {
            return;
        }
        // An offer can reach the bridge just before our placement request.
        // The bridge will refuse that request as busy; show the actual offer.
        w.calling.current = Some(LiveCall::new(update));
        publish_devices(w);
    }

    let call = w.calling.current.as_mut().unwrap();
    call.id.get_or_insert_with(|| id.to_owned());
    let previous = call.update.clone();
    apply_info(&mut call.update, info, phase, group);
    apply_roster(call, info, w.me.as_deref());
    apply_devices(call, info);
    if phase == CallPhase::Ended {
        let failure = info["detail"]
            .as_str()
            .filter(|detail| {
                matches!(
                    info["reason"].as_str(),
                    Some("media" | "error" | "connection")
                ) && (*detail == crate::calls::CALL_CONNECTION_FAILED
                    || *detail == crate::calls::GROUP_CALLS_NEED_CALL_LINK)
            })
            .map(str::to_owned);
        let call = w.calling.current.take().unwrap();
        let announce = !call.cancelled() && call.stop.is_none();
        finish(w, call, true);
        if announce && let Some(detail) = failure {
            if detail == calls::CALL_CONNECTION_FAILED {
                w.ui
                    .emit(Event::Error(calls::CALL_CONNECTION_FAILED.to_owned()));
            } else {
                w.ui
                    .emit(Event::Error(calls::GROUP_CALLS_NEED_CALL_LINK.to_owned()));
            }
        }
    } else if call.update != previous && call.stop.is_none() && !call.cancelled() {
        let update = call.update.clone();
        publish(w, update);
    }
}

fn phase(info: &Value, direction: CallDirection) -> Option<CallPhase> {
    let incoming = direction == CallDirection::Incoming;
    Some(match info["phase"].as_str()? {
        "offering" => CallPhase::Dialing,
        "ringing" if incoming => CallPhase::Incoming,
        "ringing" => CallPhase::Ringing,
        "connecting" if incoming => CallPhase::Accepted,
        "waiting" | "connecting" => CallPhase::Connecting,
        "active" => CallPhase::Active,
        "ended" => CallPhase::Ended,
        _ => return None,
    })
}

fn apply_info(update: &mut CallUpdate, info: &Value, phase: CallPhase, group: bool) {
    update.phase = phase;
    update.video |= info["video"] == true;
    update.camera_on = info["videoOn"] == true;
    update.muted = info["muted"] == true;
    if let Some(muted) = info["speakerMuted"].as_bool() {
        update.speaker_muted = muted;
    }
    if let Some(remote) = info["remoteVideo"].as_bool() {
        update.remote_video = remote && !group;
    }
    update.video_requested = info["upgrade"] == true;
    if group && update.group.is_none() {
        update.group = Some(GroupCall::default());
    }
    let since = info["since"].as_i64().filter(|since| *since > 0);
    if update.started.is_none() && (phase == CallPhase::Active || since.is_some()) {
        let elapsed = since.map_or(0, |since| now().saturating_sub(since).max(0) as u64);
        let instant = CallInstant::now();
        update.started = instant
            .checked_sub(Duration::from_secs(elapsed))
            .or(Some(instant));
    }
    if phase == CallPhase::Ended {
        end(update, info["reason"].as_str());
    }
}

fn apply_roster(call: &mut LiveCall, info: &Value, me: Option<&str>) {
    let Some(group) = &mut call.update.group else {
        return;
    };
    call.update.remote_video = false;
    if let Some(caller) = info["caller"].as_str() {
        group.caller = Some(caller.to_owned());
    }
    let Some(people) = info["participants"].as_array() else {
        return;
    };
    let mut seen = std::collections::HashSet::new();
    group.participants = people
        .iter()
        .filter_map(|person| {
            let id = person["id"].as_str()?;
            if Some(id) == me
                || !matches!(ChatKind::from_id(id), ChatKind::Direct)
                || !seen.insert(id)
            {
                return None;
            }
            let joined = person["joined"] == true;
            Some(Participant {
                id: id.to_owned(),
                joined,
                video: joined && person["video"] == true,
            })
        })
        .collect();
    if call.update.started.is_some() {
        let others = group.joined().count() as u32;
        if others > 0 {
            call.joined_peak = Some(call.joined_peak.unwrap_or(0).max(others + 1));
        }
    }
}

fn apply_devices(call: &mut LiveCall, info: &Value) {
    let devices = &info["devices"];
    let Some(selected) = devices["selected"].as_object() else {
        return;
    };
    let choice = |kind| {
        selected
            .get(kind)
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    call.update.microphone = choice("microphone");
    call.update.speaker = choice("speaker");
    call.update.camera = choice("camera");
    call.update.lost_devices = devices["unavailable"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|kind| {
            let kind = match kind.as_str()? {
                "microphone" => DeviceKind::Microphone,
                "speaker" => DeviceKind::Speaker,
                "camera" => DeviceKind::Camera,
                _ => return None,
            };
            let name = call
                .preferred
                .name(kind)
                .or_else(|| call.preferred.get(kind))?;
            Some(LostDevice {
                kind,
                name: name.to_owned(),
            })
        })
        .collect();
}

fn end(update: &mut CallUpdate, reason: Option<&str>) {
    let started = update.started.is_some();
    let outcome = match reason {
        Some("declined" | "remote_declined") => CallOutcome::Declined,
        Some("answered_elsewhere") => CallOutcome::AnsweredElsewhere,
        Some("declined_elsewhere") => CallOutcome::DeclinedElsewhere,
        Some("busy") => CallOutcome::Busy,
        Some("missed") => CallOutcome::Missed,
        Some("no_answer") if update.direction == CallDirection::Incoming => CallOutcome::Missed,
        Some("no_answer") => CallOutcome::NoAnswer,
        Some("connection" | "media" | "error") if started => CallOutcome::ConnectionLost,
        Some("connection" | "media" | "error") => CallOutcome::Failed,
        _ if started => CallOutcome::Answered,
        Some("local") => CallOutcome::Declined,
        _ if update.direction == CallDirection::Incoming => CallOutcome::Missed,
        _ => CallOutcome::NoAnswer,
    };
    update.phase = if matches!(outcome, CallOutcome::Failed | CallOutcome::ConnectionLost) {
        CallPhase::Failed
    } else {
        CallPhase::Ended
    };
    update.outcome = Some(outcome);
    update.camera_on = false;
    update.remote_video = false;
    update.video_requested = false;
}

fn finish(w: &mut Worker<'_>, call: LiveCall, was_current: bool) {
    if let Some(id) = &call.id {
        if w.calling.recent.len() == RECENT_CALLS {
            w.calling.recent.pop_front();
        }
        w.calling.recent.push_back(id.clone());
    }
    if was_current && !call.cancelled() && call.stop.is_none() {
        publish(w, call.update.clone());
    }
    if let Err(error) = file_call(w, &call) {
        log::warn!("Could not record a Baileys call: {error}");
    }
}

pub(super) fn reset(w: &mut Worker<'_>) {
    if let Some(mut call) = w.calling.current.take() {
        end(&mut call.update, Some("connection"));
        finish(w, call, true);
    }
    if w.me.is_none() {
        w.calling.recent.clear();
    }
    w.calling.devices_pending = false;
    w.calling.devices_requested = false;
}

fn publish(w: &Worker<'_>, update: CallUpdate) {
    w.ui.emit(Event::Call(Box::new(update)));
}

fn publish_log(w: &Worker<'_>) -> crate::archive::Result<()> {
    w.ui.emit(Event::CallLog {
        entries: w.archive.call_log(crate::archive::CALL_LOG_LIMIT)?,
        session: CALL_LOG_SESSION,
    });
    Ok(())
}

fn file_call(w: &Worker<'_>, call: &LiveCall) -> crate::archive::Result<()> {
    let (Some(id), Some(status), Some(me)) = (&call.id, call.update.outcome, w.me.as_deref())
    else {
        return Ok(());
    };
    let update = &call.update;
    let link = update.group.as_ref().is_some_and(|group| group.link);
    let chat = if link { CALL_LINK_CHAT } else { &update.chat };
    if chat.is_empty() || me == chat {
        return Ok(());
    }
    let from_me = update.direction == CallDirection::Outgoing;
    let local_id = format!("{CALL_ENTRY_PREFIX}{id}");
    if w.archive.message(chat, &local_id)?.is_some()
        || w.archive
            .message(chat, id)?
            .is_some_and(|row| matches!(row.content, Content::Call { .. }))
        || w.archive.message_removed(chat, &local_id)?
        || w.archive.message_removed(chat, id)?
    {
        return Ok(());
    }
    if !link {
        if w.archive
            .removal_point(chat)?
            .is_some_and(|through| call.timestamp <= through)
        {
            return Ok(());
        }
        w.archive
            .ensure_chat(chat, crate::model::phone_of(chat).unwrap_or(chat))?;
    }
    let message = Message {
        id: local_id.clone(),
        chat: chat.to_owned(),
        sender: if from_me {
            me
        } else {
            update
                .group
                .as_ref()
                .and_then(|group| group.caller.as_deref())
                .unwrap_or(chat)
        }
        .to_owned(),
        sender_name: None,
        from_me,
        timestamp: call.timestamp,
        history_order: None,
        content: Content::Call {
            video: update.video,
            status,
            duration: update
                .started
                .map_or(0, |started| started.elapsed().as_secs()),
            group: update.group.is_some(),
            participants: call.joined_peak,
        },
        status: Delivery::None,
        delivered_at: None,
        read_at: None,
        quoted: None,
        reactions: Vec::new(),
        edited: false,
        mentions: Vec::new(),
        forwarded: false,
        thumbnail: None,
    };
    w.archive
        .insert_with_call_log_state(&message, None, false)?;
    // A durable barrier can also be written between the check above and the
    // insert (for example by a synced chat clear); never announce a row that
    // was not stored.
    if w.archive.message(chat, &local_id)?.is_none() {
        return Ok(());
    }
    if !link {
        w.ui.emit(Event::Messages {
            chat: chat.to_owned(),
            messages: vec![message],
            older: false,
            complete: false,
        });
        w.emit_chat(chat)?;
    }
    publish_log(w)
}

fn video_frame(w: &mut Worker<'_>, value: &Value) {
    let Some(call) = w.calling.current.as_mut() else {
        return;
    };
    if call.id.is_none()
        || call.id.as_deref() != value["id"].as_str()
        || call.stop.is_some()
        || call.cancelled()
    {
        return;
    }
    let local = match value["stream"].as_str() {
        Some("local") if call.update.camera_on => true,
        Some("remote") => false,
        _ => return,
    };
    let from = if local {
        None
    } else if let Some(group) = &call.update.group {
        let Some(sender) = value["from"].as_str().filter(|sender| {
            group
                .participants
                .iter()
                .any(|person| person.id == *sender && person.video)
        }) else {
            return;
        };
        Some(sender.to_owned())
    } else if value["from"].is_null() {
        None
    } else {
        return;
    };
    let Some(frame) = value["jpeg"].as_str().and_then(decode_frame).map(Arc::new) else {
        return;
    };
    if !local && from.is_none() && (!call.update.remote_video || !call.update.video) {
        call.update.remote_video = true;
        call.update.video = true;
        w.ui.emit(Event::Call(Box::new(call.update.clone())));
    }
    let (local, remote) = if local {
        (Some(frame), None)
    } else {
        (None, Some(frame))
    };
    w.ui.emit(Event::CallVideo {
        local,
        remote,
        from,
    });
}

fn decode_frame(encoded: &str) -> Option<egui::ColorImage> {
    if encoded.len() > MAX_FRAME_BASE64 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    if image::guess_format(&bytes).ok()? != image::ImageFormat::Jpeg {
        return None;
    }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_FRAME_SIDE);
    limits.max_image_height = Some(MAX_FRAME_SIDE);
    limits.max_alloc = Some(16 * 1024 * 1024);
    reader.limits(limits);
    let pixels = reader.decode().ok()?.into_rgba8();
    Some(egui::ColorImage::from_rgba_unmultiplied(
        [pixels.width() as usize, pixels.height() as usize],
        pixels.as_raw(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PEER: &str = "15550000001@s.whatsapp.net";
    const SELF: &str = "15550000002@s.whatsapp.net";
    const GROUP: &str = "120363000000000009@g.us";

    fn fixture() -> (Ui, std::sync::mpsc::Receiver<Event>) {
        let (events, received) = std::sync::mpsc::channel();
        (
            Ui {
                events,
                waker: Waker::default(),
            },
            received,
        )
    }

    #[test]
    fn device_snapshot_and_preferences_are_available_to_the_picker() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let preferred = DevicePreferences {
            microphone: Some("past-mic".to_owned()),
            microphone_name: Some("Home microphone".to_owned()),
            ..DevicePreferences::default()
        };
        assert!(
            local_command(&mut w, Command::SetPreferredDevices(preferred))
                .unwrap()
                .is_none()
        );
        response(
            &mut w,
            Pending::Devices,
            &json!({ "ok": {
                "microphones": [{ "id": "current-mic", "label": "USB mic" }],
                "speakers": [],
                "cameras": [{ "id": "current-cam", "label": "USB camera" }],
            }}),
        )
        .unwrap();
        assert!(
            matches!(received.try_recv().unwrap(), Event::CallDevices(devices)
            if devices.microphones[0].id == "current-mic" && devices.cameras[0].label == "USB camera")
        );
        assert_eq!(choices(&w.calling.preferred)["microphone"], "past-mic");

        event(&mut w, &incoming("ours", "ringing"));
        w.calling.current.as_mut().unwrap().preferred = w.calling.preferred.clone();
        let _ = received.try_iter().count();
        let mut active = incoming("ours", "active");
        active["call"]["speakerMuted"] = json!(true);
        active["call"]["devices"] = json!({
            "selected": { "microphone": null, "speaker": null, "camera": "current-cam" },
            "unavailable": ["microphone"],
        });
        event(&mut w, &active);
        assert!(matches!(received.try_recv().unwrap(), Event::Call(update)
        if update.speaker_muted && !update.muted && update.camera.as_deref() == Some("current-cam")
            && update.lost_devices == [LostDevice {
                kind: DeviceKind::Microphone,
                name: "Home microphone".to_owned(),
            }]));
    }

    fn worker(ui: &Ui) -> Worker<'_> {
        let mut w = Worker::new(ui, Archive::in_memory().unwrap(), Locale::English);
        w.link = LinkStatus::Connected;
        w.me = Some(SELF.to_owned());
        w
    }

    fn incoming(id: &str, phase: &str) -> Value {
        json!({
            "event": "call",
            "call": { "id": id, "chat": PEER, "direction": "incoming", "phase": phase }
        })
    }

    fn outgoing(id: &str, phase: &str) -> Value {
        json!({
            "event": "call",
            "call": { "id": id, "chat": PEER, "direction": "outgoing", "phase": phase }
        })
    }

    #[test]
    fn outgoing_event_before_rpc_keeps_the_window_generation_and_timer() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let generation = 42;
        let update = CallUpdate::placing(generation, PEER.to_owned(), false);
        w.calling.current = Some(LiveCall::new(update));
        event(&mut w, &outgoing("ours", "ringing"));
        assert!(matches!(
            received.try_recv().unwrap(),
            Event::Call(update) if update.generation == generation && update.phase == CallPhase::Ringing
        ));
        response(
            &mut w,
            Pending::Start(generation),
            &json!({ "ok": { "id": "ours" } }),
        )
        .unwrap();
        let mut active = outgoing("ours", "active");
        active["call"]["since"] = json!(now() - 3);
        event(&mut w, &active);
        let Event::Call(update) = received.try_recv().unwrap() else {
            panic!("expected an active call");
        };
        assert_eq!(update.phase, CallPhase::Active);
        assert!(update.started.unwrap().elapsed() >= Duration::from_secs(3));
        event(&mut w, &active);
        assert!(
            received.try_recv().is_err(),
            "a repeated event must not reset the timer"
        );
        reset(&mut w);
        assert!(matches!(
            received.try_recv().unwrap(),
            Event::Call(update) if update.outcome == Some(CallOutcome::ConnectionLost)
        ));
    }

    #[test]
    fn abandoned_outgoing_call_is_kept_until_its_bridge_id_is_known() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let generation = 41;
        let mut call = LiveCall::new(CallUpdate::placing(generation, PEER.to_owned(), false));
        let cancel = Arc::new(AtomicBool::new(true));
        call.cancel = Some(Arc::clone(&cancel));
        call.stop("hangup");
        w.calling.current = Some(call);
        event(&mut w, &outgoing("ours", "offering"));
        response(
            &mut w,
            Pending::Start(generation),
            &json!({ "ok": { "id": "ours" } }),
        )
        .unwrap();
        assert!(received.try_recv().is_err());
        let call = w.calling.current.as_ref().unwrap();
        assert_eq!(call.id.as_deref(), Some("ours"));
        assert_eq!(call.stop.unwrap().method, "hangup");
        event(&mut w, &outgoing("ours", "ended"));
        assert!(w.calling.current.is_none());
        event(&mut w, &outgoing("ours", "ringing"));
        assert!(
            received
                .try_iter()
                .all(|event| !matches!(event, Event::Call(_)))
        );
    }

    #[test]
    fn an_incoming_offer_that_wins_the_race_survives_the_busy_placement_reply() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let generation = calls::next_generation();
        let update = CallUpdate::placing(generation, PEER.to_owned(), false);
        w.calling.current = Some(LiveCall::new(update));
        event(&mut w, &incoming("theirs", "ringing"));
        response(
            &mut w,
            Pending::Start(generation),
            &json!({ "error": "You are already in a call." }),
        )
        .unwrap();
        let events: Vec<_> = received.try_iter().collect();
        assert!(matches!(
            events.as_slice(),
            [Event::CallDevices(_), Event::Call(update)]
                if update.generation > generation && update.phase == CallPhase::Incoming
        ));
        assert_eq!(
            w.calling.current.as_ref().unwrap().id.as_deref(),
            Some("theirs")
        );
    }

    #[test]
    fn failed_answer_unwinds_the_ringing_surface_and_schedules_decline() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        event(&mut w, &incoming("missed", "ringing"));
        let generation = w.calling.current.as_ref().unwrap().update.generation;
        let _ = received.try_iter().count();
        response(
            &mut w,
            Pending::Answer(generation),
            &json!({ "error": "No microphone" }),
        )
        .unwrap();
        let events: Vec<_> = received.try_iter().collect();
        assert!(matches!(
            events.as_slice(),
            [Event::Call(update), Event::Error(reason)]
                if update.phase == CallPhase::Failed && reason == "No microphone"
        ));
        assert_eq!(
            w.calling.current.as_ref().unwrap().stop.unwrap().method,
            "decline"
        );
    }

    #[test]
    fn a_group_427_refusal_clears_placement_and_shows_call_link_guidance() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let generation = calls::next_generation();
        let mut placing = CallUpdate::placing(generation, GROUP.to_owned(), false);
        placing.group = Some(GroupCall::default());
        w.calling.current = Some(LiveCall::new(placing));
        response(
            &mut w,
            Pending::Start(generation),
            &json!({ "error": crate::calls::GROUP_CALLS_NEED_CALL_LINK }),
        )
        .unwrap();
        let events: Vec<_> = received.try_iter().collect();
        assert!(matches!(
            events.as_slice(),
            [Event::Call(update), Event::Error(reason)]
                if update.phase == CallPhase::Failed
                    && update.outcome == Some(CallOutcome::Failed)
                    && reason == crate::calls::GROUP_CALLS_NEED_CALL_LINK
        ));
        assert!(
            w.calling.current.is_none(),
            "the failed placement is released so a retry can start"
        );
    }

    #[test]
    fn a_media_setup_failure_event_shows_its_connectivity_message() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let generation = 42;
        let mut call =
            LiveCall::new(CallUpdate::placing(generation, PEER.to_owned(), false));
        call.id = Some("mediafail".to_owned());
        w.calling.current = Some(call);
        let mut ended = outgoing("mediafail", "ended");
        ended["call"]["reason"] = json!("media");
        ended["call"]["detail"] = json!(crate::calls::CALL_CONNECTION_FAILED);
        event(&mut w, &ended);
        let events: Vec<_> = received.try_iter().collect();
        assert!(events.iter().any(|event| matches!(
            event,
            Event::Call(update)
                if update.phase == CallPhase::Failed
                    && update.outcome == Some(CallOutcome::Failed)
        )));
        assert!(events.iter().any(|event| matches!(
            event,
            Event::Error(reason) if reason == crate::calls::CALL_CONNECTION_FAILED
        )));
        assert!(w.calling.current.is_none());
    }

    #[test]
    fn distinct_completed_calls_and_offline_misses_are_filed_once() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        for id in ["first", "second"] {
            let mut notice = incoming(id, "ended");
            notice["call"]["reason"] = json!("missed");
            event(&mut w, &notice);
            event(&mut w, &notice);
        }
        let entries = w.archive.call_log(10).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|entry| matches!(
            entry.content,
            Content::Call {
                status: CallOutcome::Missed,
                ..
            }
        )));
        assert!(
            received
                .try_iter()
                .all(|event| !matches!(event, Event::Call(_)))
        );

        w.link = LinkStatus::Disconnected {
            reason: "fixture".to_owned(),
        };
        local_command(
            &mut w,
            Command::ClearCallLog {
                through: now(),
                session: CALL_LOG_SESSION,
            },
        )
        .unwrap();
        assert!(w.archive.call_log(10).unwrap().is_empty());
        assert!(
            w.archive
                .message(PEER, &format!("{CALL_ENTRY_PREFIX}first"))
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn link_mode_is_preserved_after_binding_the_bridge_id() {
        assert_eq!(
            join_url("AbCdEf1234567890", true).as_deref(),
            Some("https://call.whatsapp.com/video/AbCdEf1234567890")
        );
        assert!(join_url("AbCdEf1234567890#bad", false).is_none());
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let mut placing = CallUpdate::placing(5, String::new(), false);
        placing.group = Some(GroupCall {
            link: true,
            ..GroupCall::default()
        });
        w.calling.current = Some(LiveCall::new(placing));
        response(
            &mut w,
            Pending::Start(5),
            &json!({ "ok": { "id": "link" } }),
        )
        .unwrap();
        event(
            &mut w,
            &json!({
                "event": "call",
                "call": { "id": "link", "direction": "outgoing", "phase": "waiting", "group": true }
            }),
        );
        assert!(matches!(
            received.try_recv().unwrap(),
            Event::Call(update)
                if update.generation == 5 && update.phase == CallPhase::Connecting
                    && update.group.as_ref().is_some_and(|group| group.link)
        ));
    }

    #[test]
    fn video_events_only_draw_valid_frames_for_the_current_call() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        event(&mut w, &incoming("ours", "ringing"));
        let mut active = incoming("ours", "active");
        active["call"]["video"] = json!(true);
        active["call"]["videoOn"] = json!(true);
        event(&mut w, &active);
        let _ = received.try_iter().count();

        let picture = image::RgbImage::new(2, 2);
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 85)
            .encode_image(&picture)
            .unwrap();
        let encoded = STANDARD.encode(&jpeg);
        let mut frame = json!({
            "event": "callVideo", "id": "stale", "stream": "local", "jpeg": encoded,
        });
        event(&mut w, &frame);
        assert!(received.try_recv().is_err());
        frame["id"] = json!("ours");
        event(&mut w, &frame);
        assert!(matches!(
            received.try_recv().unwrap(),
            Event::CallVideo { local: Some(image), remote: None, .. } if image.size() == [2, 2]
        ));
        frame["stream"] = json!("remote");
        frame["jpeg"] = json!("invalid JPEG");
        event(&mut w, &frame);
        assert!(received.try_recv().is_err());
        frame["jpeg"] = json!(encoded);
        event(&mut w, &frame);
        assert!(matches!(received.try_recv().unwrap(), Event::Call(update) if update.remote_video));
        assert!(matches!(
            received.try_recv().unwrap(),
            Event::CallVideo { local: None, remote: Some(image), from: None } if image.size() == [2, 2]
        ));
    }

    #[test]
    fn a_removed_call_message_barrier_keeps_live_filing_from_recreating_or_announcing_it() {
        let (ui, received) = fixture();
        let mut w = worker(&ui);
        let local = format!("{CALL_ENTRY_PREFIX}blocked");
        w.archive.delete_message(PEER, &local).unwrap();
        let mut call = LiveCall::new(CallUpdate::placing(calls::next_generation(), PEER.to_owned(), false));
        call.id = Some("blocked".to_owned());
        call.update.outcome = Some(CallOutcome::Missed);
        file_call(&w, &call).unwrap();
        assert!(w.archive.chat(PEER).unwrap().is_none());
        assert!(w.archive.message(PEER, &local).unwrap().is_none());
        assert!(w.archive.call_log(10).unwrap().is_empty());
        assert!(received.try_recv().is_err());

        w.archive.delete_message(PEER, "phone-first").unwrap();
        call.id = Some("phone-first".to_owned());
        file_call(&w, &call).unwrap();
        assert!(w.archive.message(PEER, "phone-first").unwrap().is_none());
        assert!(
            w.archive
                .message(PEER, &format!("{CALL_ENTRY_PREFIX}phone-first"))
                .unwrap()
                .is_none()
        );
        assert!(w.archive.call_log(10).unwrap().is_empty());
        assert!(received.try_recv().is_err());
    }
}

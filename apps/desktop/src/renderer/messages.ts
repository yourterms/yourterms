// Every string the window shows. Components call t() and never inline text, so adding
// Dutch and French later is one more catalogue of the same type, chosen by the user's language.
// A label keeps its first wording unless the copy review before the first release gave a reason
// to change one.
import {
  type ClientMethod,
  errorCodes,
  MAX_TEXT_LENGTH,
  type MessageRef,
  type ModelSelection,
  type TurnError,
} from "@yourterms/protocol";
import type { RunnerReply } from "../preload/bridge.ts";
import { selectionIssue } from "./agent/models.ts";
import type { RunnerState } from "./runner/store.ts";

// Keyboard hints use the platform's own notation.
const isMac = navigator.userAgent.includes("Mac");

const en = {
  "app.name": "YourTerms",

  "failed.title": "Something went wrong",
  "failed.description":
    "This window ran into a problem. Reload it to continue; your chats are safe on the agent host.",
  "failed.reload": "Reload",
  "updated.title": "The app was updated",
  "updated.description": "Restart to finish.",
  "updated.restart": "Restart",

  "runner.starting": "Starting…",
  "runner.connecting": "Connecting…",
  "runner.ready": "Connected",
  "runner.unavailable": "Chat unavailable",
  "runner.tryAgain": "Try again",
  "runner.noAddress": "No host address is set.",
  "runner.modelNotReady":
    "No AI model is set up yet. Add a provider’s API key in Settings › Models.",

  "nav.expand": "Expand the agents list",
  "nav.collapse": "Collapse the agents list",
  "nav.openSidebar": "Open sidebar",
  "nav.closeSidebar": "Close sidebar",
  "nav.close": "Close",
  "nav.resizeList": "Resize the agents list",
  "nav.resizeThread": "Resize the thread",

  "topBar.menu": "Menu",

  "banner.label": "Connection",
  "banner.disconnected": "Disconnected",
  "banner.retryIn": "Trying again in {seconds} s.",
  "banner.retrying": "Trying again…",
  "banner.openSettings": "Open settings",
  "banner.connectedAgain": "Connected again",

  "rail.label": "Main",
  "rail.agents": "Agents",
  "rail.activity": "Activity",
  "rail.profile": "{name}, profile and settings",

  "sidebar.label": "Agents",

  "newMessage.open": "New message",
  "newMessage.to": "To:",
  "newMessage.find": "Find an agent",
  "newMessage.placeholder": "Find an agent",
  "newMessage.noRecipient": "Choose who the message goes to.",
  "newMessage.none": "No agents found.",
  "newMessage.choosing":
    "Choose an agent in the To: field, or press Escape there to keep the one shown.",
  "newMessage.close": "Close new message",
  "newMessage.agents": "Agents",
  "newMessage.showMore": "Show more ({count} more)",

  "search.open": "Search",
  "search.shortcut": isMac ? "⌘K" : "Ctrl+K",
  "search.field": "Search agents, threads and messages",
  "search.agents": "Agents",
  "search.threads": "Threads",
  "search.messages": "Messages",
  "search.none": "No agents, threads or messages match.",
  "search.noMessages": "No messages match.",
  "search.more": "Show more messages",
  "search.inThread": "Thread in {agent}: {title}",
  "search.threadLabel": "Thread {title}, in {agent}, {time}",
  "search.matchLabel": "{sender}, in {where}, {time}: {excerpt}",
  "search.failed": "Couldn’t search messages.",
  "search.threadsFailed": "Couldn’t search threads.",
  "search.short":
    "To search threads and messages, type a word of 2 or more letters or digits.",

  "find.open": isMac
    ? "Search chat and threads (⌘F)"
    : "Search chat and threads (Ctrl+F)",
  "find.field": "Search chat and threads",
  "find.searching": "Searching…",
  "find.none": "No matches",
  "find.short": "Type a word of 2 or more letters or digits",
  "jump.gone": "That message can’t be opened.",
  "find.count": "{current} of {total}",
  "find.countAtLeast": "{current} of {total}+",
  "find.older": "Older match",
  "find.newer": "Newer match",
  "find.close": "Close search",

  "dialog.cancel": "Cancel",
  "dialog.save": "Save",
  "dialog.close": "Close",
  "dialog.saved": "Saved",
  "dialog.deleting": "Deleting…",
  "dialog.archiving": "Archiving…",
  "dialog.resetting": "Resetting…",
  "dialog.removing": "Removing…",

  "starter.title": "What should {name} help you with?",
  "starter.whatYouDo": "Tell me what you can do for me",
  "starter.planWeek": "Help me plan my week",
  "starter.draftEmail":
    "Draft an email reminding a client to send their documents for the annual accounts",
  "starter.research":
    "Look up this quarter’s VAT return deadline in Belgium and give me a short answer",
  "starter.hint": "Choose one to send it, or write your own message.",

  "background.title": "Background work",
  "background.loading": "Loading…",
  "background.loadFailed": "Couldn’t load background work",
  "background.empty": "No background work yet",
  "background.running": "Running",
  "background.finished": "Finished",
  "background.more": "Show more",
  "background.showInChat": "Show in chat",
  "background.output": "Output",
  "background.reading": "Reading output…",
  "background.callResult":
    "This work uses one of the agent’s connected tools. Its result goes to the agent in this conversation, so no output shows here.",
  "background.gone": "Its output can’t be shown.",

  "chat.loading": "Loading chat…",
  "chat.transcript": "Conversation",
  "chat.you": "You",
  "chat.showWhole": "Show the whole message ({size})",
  "chat.loadFailed": "Couldn’t load the whole message.",
  "chat.archived": "Archived",
  "chat.jumpToLatest": "Jump to newest message",
  "chat.jumpWhileWorking": "{name} is working…, jump to newest message",
  "chat.noReplyText": "The reply came back empty.",
  "chat.copyCode": "Copy code",
  "chat.copied": "Copied",
  "chat.copyFailed": "Couldn’t copy",
  "chat.retryPrompt": "Edit and send again",
  "chat.sentDuringReply": "Sent during this reply",
  "chat.restoring": "Updating chat…",

  "thread.newThread": "New thread",
  "thread.reply": "Continue in thread",
  "thread.replyToYours": "Continue in thread from your message",
  "thread.oneReply": "1 reply",
  "thread.replying": "{name} is replying…",
  "thread.started": "Thread started",
  "thread.replies": "{count} replies",
  "thread.lastReply": "Last reply {time}",
  "thread.unread": "Unread replies",
  "thread.new": "New",
  "thread.failed": "Failed",
  "thread.answered": "✓ Answered",
  "thread.answeredWith": "✓ {answer}",
  "thread.repliedTo": "Replied to a thread:",
  "thread.postedFromThread": "Posted from a thread",
  "thread.view": "View thread",
  "thread.title": "Thread",
  "thread.transcript": "Thread replies",
  "thread.close": "Close thread",
  "thread.actions": "Thread actions",
  "thread.delete": "Delete thread…",
  "thread.actionsOf": "Actions for {title}",
  "thread.showInChat": "Show original message",
  "thread.cannotContinue":
    "Couldn’t use the original message. Check that it’s still there before you try again.",
  "thread.checkingSource": "Checking the original message…",
  "thread.sourceGone":
    "The original message is no longer available. A new thread starts without the earlier messages.",
  "thread.markUnread": "Mark as unread",
  "thread.markUnreadNone": "This thread has no reply to mark as unread.",
  "thread.rename": "Rename thread…",
  "thread.renameTitle": "Rename thread",
  "thread.renameField": "Title",
  "thread.deleteTitle": "Delete this thread?",
  "thread.deleteDescription":
    "Its messages, files and background work are deleted for good. What it sent to the chat stays, and so does what the agent saved to its computer, memory and skills.",
  "thread.deleteConfirm": "Delete thread",
  "thread.deleteBusy":
    "The agent is still replying in this thread. Wait for the reply to finish or stop it, then delete the thread.",
  "message.copy": "Copy text",
  "message.copyShortcut": isMac ? "⌘C" : "Ctrl+C",
  "message.actions": "Message actions",
  "message.from": "Message from {name}",
  "system.line": "Event in the chat",
  "message.more": "More actions",
  "message.useAgain": "Use again",
  "message.useAgainKey": "↑",
  "message.delete": "Delete message…",
  "message.deleteTitle": "Delete this message?",
  "message.deleteDescription":
    "It is deleted for good, in both places if it was also sent to the chat or its thread, and the agent is no longer sent it. Its files go with it unless another message uses them, and a thread started on it stays. The agent may still remember it through earlier summaries, its replies or its memory; you can ask it to forget.",
  "message.deleteConfirm": "Delete message",
  "message.deleted": "This message was deleted",
  "forward.message": "Forward message…",
  "forward.title": "Forward this message",
  "forward.shareTitle": "Share this file",
  "forward.note": "Add a message, if you’d like.",
  "forward.noteLabel": "Message",
  "forward.preview": "What you’re forwarding",
  "forward.send": "Forward",
  "forward.sending": "Forwarding…",
  "forward.share": "Share",
  "forward.sharing": "Sharing…",
  "forward.close": "Close",
  "forward.chooseFirst": "Choose who it goes to.",
  "forward.readFailed": "The file couldn’t be read from the agent host.",
  "forward.uploadFailed": "The file couldn’t be shared. Try again.",
  "forward.card": "Forwarded message from {name}",
  "forward.inChat": "In {name}’s chat",
  "forward.inThread": "In a thread of {name}’s chat",
  "forward.view": "View message",
  "forward.unavailable": "The original message is no longer available.",
  "forward.again": "Forward again",
  "forward.againSent": "Forwarded again",
  "forward.queued": "Forwarded message",
  "share.file": "Share file…",
  "share.fileNamed": "Share {name}",
  "thread.alsoToChat": "Also send to the chat",
  "thread.alsoInChat": "Also sent to the chat",
  "thread.placeholder": "Reply…",

  "activity.heading": "Activity",
  "activity.unreadCount": "{count} unread",
  "activity.manyUnread": "99+",
  "activity.loading": "Loading activity…",
  "activity.empty":
    "Nothing yet. Agents’ replies in threads, their questions and connection requests, and how their background work ended show here.",
  "activity.markAllRead": "Mark all as read",
  "activity.more": "Show earlier activity",
  "activity.reply": "Thread reply",
  "activity.question": "Asked you a question",
  "activity.questions": "Asked you {n} questions",
  "activity.connect": "Proposed a connection",
  "activity.task": "Background work",
  "activity.signIn": "Asked you to sign in",
  "activity.run": "Routine failed",
  "activity.reconnect": "Reconnect",
  "activity.pause": "Pause routine",
  "activity.paused": "Routine paused",
  "activity.routineDeleted": "Routine deleted",
  "activity.connectionRemoved": "Connection removed",
  "activity.inThread": "in thread: {title}",
  "activity.taskFailed": "Failed",
  "activity.taskStopped": "Stopped at a limit",
  "activity.taskInterrupted": "Stopped",
  "activity.taskLost": "Outcome unknown",

  "tabs.label": "Chat",
  "tabs.messages": "Messages",
  "threads.title": "Threads",
  "threads.loading": "Loading threads…",
  "threads.more": "Show more threads",
  "threads.moreWaiting": "Show more waiting threads",
  "threads.empty": "No threads yet",
  "threads.drafts": "Drafts",
  "threads.moreDrafts": "Show more drafts",
  "threads.waiting": "Waiting for you",
  "header.more": "More",
  "header.settings": "Agent settings…",
  "header.routines": "Routines…",
  "header.connections": "Connections…",
  "header.memory": "Memory…",
  "header.skills": "Skills…",

  "send.checking": "Confirming send…",
  "send.unconfirmed": "Send not confirmed",
  "send.retryDelivery": "Send again",
  "send.notSent": "Message not sent",
  "send.noRoom":
    "The app has run out of room to save messages. Clear a long draft in another chat, then send again.",
  "send.restorePrompt": "Put back in message box",
  "send.editDraft": "Edit draft",
  "send.withdrawn": "Send cancelled",
  "send.withdrawnInBox": "Your message is back in the message box.",
  "send.retryHint": "Sending again can’t create a duplicate.",
  // Sent in the member's place, and read by the agent, with a message too long for the AI model
  // to read at once, which goes as the attached file {name} instead.
  "send.asFile":
    "My message is in the attached file {name}, because it was too long to send as text.",

  // Putting an earlier message back while the message box holds another draft.
  "recover.hasDraft": "The message box already has a draft",
  "recover.copy": "Copy earlier message",
  "recover.replace": "Replace draft with earlier message",
  "recover.replaceDraft": "Replace draft with earlier draft",
  "recover.copyDraft": "Copy earlier draft",
  "recover.review": "Review the text, then send it as a new message.",

  "turn.working": "Working…",
  "turn.agentWorking": "{name} is working…",
  "turn.stopping": "Stopping…",
  "turn.stopPending": "Stop requested, not yet confirmed",
  "turn.completed": "Reply complete",
  "turn.stopped": "Stopped",
  "turn.interrupted": "Interrupted",
  "turn.failed": "Failed",
  "turn.compactFailed": "Compact didn’t finish",

  "composer.label": "Message",
  "composer.placeholder": "Message {name}",
  "composer.placeholderNone": "Message",
  "composer.placeholderWorking": isMac
    ? "Return to send now, ⌘Return to send after this reply"
    : "Enter to send now, Ctrl+Enter to send after this reply",
  "composer.send": "Send",
  "composer.stop": "Stop reply",
  "composer.stopKey": "Esc",
  // The Send menu: each way to send with its key.
  "composer.moreWays": "More ways to send",
  "composer.sendNow": "Send now",
  "composer.sendAfter": "Send after this reply",
  "composer.startThread": "Send in new thread",
  "composer.moveThread": "Move to new thread",
  "composer.startThreadNote": "Starts without earlier messages.",
  "composer.sendKey": isMac ? "Return" : "Enter",
  "composer.queueKey": isMac ? "⌘Return" : "Ctrl+Enter",
  "composer.threadKey": isMac ? "⌘⌥Return" : "Ctrl+Alt+Enter",
  "composer.queueHint": isMac
    ? "⌘Return sends after this reply"
    : "Ctrl+Enter sends after this reply",
  "composer.busy":
    "You can send the next message once this one is answered or stopped.",
  // Up in the message box: which earlier message the box shows, 1 the newest.
  "composer.earlierPlace": "Earlier message {at} of {count} · ↓ newer",
  "composer.unconfirmed":
    "You can send a new message once this one is confirmed.",

  "model.loading": "Loading models…",

  // Why the runner refused a request (protocol README, "Errors").
  "error.threadBusy": "This chat already has a reply in progress.",
  "error.changeArchived":
    "This conversation is archived. If the agent is archived too, choose Restore agent in its chat.",
  "error.modelArchived":
    "This agent is archived. Nothing was saved. Choose the current model again to save your other edits.",
  "error.routineModelArchived":
    "The agent is archived. Choose Restore agent in its chat before changing the routine’s model.",
  "error.threadArchived":
    "This chat is archived. Restore it to send a message.",
  "error.modelUnavailable":
    "This AI model isn’t available. Choose another in the agent’s Settings, or try again later.",
  "error.messageTooLong":
    "This message is too long to send. Shorten it and try again.",
  "error.sendInvalid": "Check the message and try again.",
  "error.followUpsFull":
    "Too many messages are waiting for this reply. Send this one after it, or withdraw one.",
  "error.changeInvalid":
    "This change couldn’t be saved. Restart the app; if this message stays, contact support.",

  // Why an accepted turn failed (protocol README, "Turn outcomes").
  "turnError.providerAuthFailed":
    "Access to this AI model was refused. Choose another in the agent’s Settings, or contact support.",
  "turnError.providerRateLimited":
    "The AI model is limiting requests. Try again later.",
  "turnError.providerOutOfCredit":
    "The AI model’s account is out of credit. Add credit with the model provider, then send the message again.",
  "turnError.providerUnreachable":
    "Couldn’t reach the AI model. Check the internet connection, then send the message again.",
  "turnError.contextTooLong":
    "The AI model can’t take in this much text. Shorten your message, choose a model with a larger context or start a new thread.",
  "turnError.providerError":
    "The AI model returned an error. Send the message again.",
  "turnError.internalError":
    "Something went wrong while writing the reply. Send the message again.",

  "turn.cutOff": "The reply stopped at its maximum length.",
  "turn.stepLimit": "The agent stopped at the most steps one reply can take.",
  "recover.replaceKeepsCopy":
    "Your current draft is kept, so you can restore it",
  "recover.restoreEarlier": "Restore earlier draft",
  // Up, Use again or Restore earlier draft did nothing: the storage refused the draft's copy.
  "recover.noRoom": "Not enough space to keep your draft",
  "recover.dismissEarlier": "Dismiss earlier draft",
  "chat.loadEarlier": "Load earlier messages",
  "chat.loadingEarlier": "Loading earlier messages…",
  "chat.loadEarlierFailed": "Couldn’t load earlier messages",

  // The language the assistant uses, for the whole app.
  "language.title": "Assistant language",
  "language.auto": "Automatic",
  "language.nl": "Dutch",
  "language.fr": "French",
  "language.en": "English",

  "host.name": "Agent host",
  // Reasons, which name the agent host or the agent.
  "host.noAnswer": "The agent host didn’t respond.",
  "host.notConnected": "The agent host wasn’t connected.",
  "host.error": "The agent host ran into an unexpected problem. Try again.",
  "host.notFound": "This chat or agent couldn’t be found. Choose another one.",
  "host.textTooLong":
    "This is too long for the AI model to read at once. Put the long part in a file and attach it to a message.",
  "host.appOutdated":
    "This app is too old for your agent host. Update the app to connect.",
  "host.hostOutdated":
    "Your agent host is too old for this app. Update the agent host to connect.",
  "host.restarted": "The agent host restarted",
  "hostAddress.title": "Connect to your agent host",
  "hostAddress.description":
    "Enter the address of the machine your agents run on. The app remembers it.",
  "hostAddress.field": "Host address",
  "hostAddress.example": "devbox:4711",
  "hostAddress.invalid": "Enter the address as host:port, such as devbox:4711.",
  "hostAddress.connect": "Connect",
  "hostAddress.cancel": "Cancel",
  "hostAddress.change": "Change address",

  "time.today": "Today",
  "time.yesterday": "Yesterday",
  "chip.remove": "Remove {name}",

  "agent.new": "New agent",
  "agent.newTitle": "New agent",
  "agent.dialogDescription":
    "Give your agent a name and a colour. Its avatar shows the name’s initials.",
  "agent.name": "Name",
  "name.blank": "Enter a name",
  "agent.nameDescription": "Up to 64 characters",
  "agent.color": "Colour",
  "agent.colorAmber": "Amber",
  "agent.colorIris": "Iris",
  "agent.colorOlive": "Olive",
  "agent.colorBerry": "Berry",
  "agent.colorTeal": "Teal",
  "agent.colorClay": "Clay",
  "agent.colorViolet": "Violet",
  "agent.colorLime": "Lime",
  "agent.colorRose": "Rose",
  "agent.colorSea": "Sea",
  "agent.colorStone": "Stone",
  "agent.colorOrchid": "Orchid",
  "agent.create": "Create agent",
  "agent.loading": "Loading agents…",
  "agent.none": "Create an agent to start a chat.",
  "agent.actions": "Actions for {name}",
  "agent.pin": "Pin",
  "agent.unpin": "Unpin",
  "agent.markUnread": "Mark as unread",
  "agent.markRead": "Mark as read",
  "agent.makePrimary": "Make primary agent",
  "agent.primary": "Primary agent",
  "agent.label": "Agent",
  "agent.primaryFirst": "Make another agent primary first.",
  "agent.hide": "Hide from list",
  "agent.unhide": "Show in list",
  "agent.archive": "Archive agent…",
  "agent.archiveTitle": "Archive {name}?",
  "agent.archiveDescription":
    "Its background work stops, and its chat and threads take no new messages. The chat stays searchable and everything else is kept, until Restore agent brings it back.",
  "agent.archiveConfirm": "Archive agent",
  "agent.restore": "Restore agent",
  "agent.delete": "Delete agent…",
  "agent.unavailable":
    "The app isn’t connected to the agent host. This agent’s actions come back once it reconnects.",
  "agent.working": "Working…",
  "agent.workingPreview": "Working · {text}",
  "agent.newResultPreview": "New result · {text}",
  "agent.donePreview": "Done · {text}",
  "agent.needsApproval": "Needs your approval",
  "agent.question": "Asked you a question",
  "agent.questions": "{count} questions for you",
  "agent.failed": "Failed",
  "agent.inBackground": "{count} in background",
  "agent.background": "Background work running",
  "agent.unread": "Unread",
  "agent.unreadMessage": "1 unread message",
  "agent.unreadMessages": "{count} unread messages",
  "agent.forYou": "Unread messages and open requests, {count}",
  "agent.needsSignIn": "Needs you to sign in",
  "agent.waiting": "{count} waiting for you",
  "agent.pinned": "Pinned",
  "agent.hiddenGroup": "Hidden ({count})",
  "agent.archivedGroup": "Archived ({count})",
  "agent.lastFromYou": "You: {text}",
  "agent.noMessages": "No messages yet",
  "agent.dismiss": "Dismiss",
  "agent.deleteTitle": "Delete {name}?",
  "agent.deleteDescription":
    "This deletes the agent from the agent host: its chat and threads, memory, skills, connections and files, and its computer with every file on it. This can’t be undone.",
  "agent.deleteConfirm": "Delete agent",
  "agent.reset": "Reset chat…",
  "agent.resetTitle": "Reset the chat with {name}?",
  "agent.resetDescription":
    "Every message and thread in the chat is deleted for good, and their background work stops. The agent keeps its memory, skills, connections, settings and files, so it may still remember things from it.",
  "agent.resetConfirm": "Reset chat",
  "agent.resetBusy":
    "The agent is replying in its chat or a thread. Wait for the reply to finish or stop it, then reset the chat.",
  "agent.deleteBusy":
    "This agent is working. Stop its replies first, then delete it.",

  "attach.add": "Add files",
  "attach.list": "Files to send",
  "attach.sent": "Files sent",
  "attach.remove": "Remove {name}",
  "attach.uploading": "Uploading…",
  "attach.failed": "Couldn’t upload",
  "attach.unreadable": "Couldn’t read the file",
  "attach.tooLarge": "Over 10 MB",
  "attach.tooMany": "This message has reached its 10-file limit",
  "attach.waiting": "The message sends once its files have uploaded.",
  "attach.removeFailed": "Remove the files that couldn’t be added, then send.",

  "file.kind": "File",
  "file.kilobytes": "{size} KB",
  "file.megabytes": "{size} MB",
  "file.open": "Open {name}",
  "file.download": "Download {name}",
  "file.downloadFailed": "Couldn’t download.",
  "file.gone": "This file is no longer on the agent host.",
  "file.tryAgain": "Try again.",

  // The file viewer (viewer/FileViewer.tsx).
  "viewer.loading": "Loading file…",
  "viewer.download": "Download",
  "viewer.more": "More actions",
  "viewer.openWith": "Open with your default app",
  "viewer.showInFolder": "Show in folder",
  "viewer.openFailed": "The file couldn’t be opened in another app.",
  "viewer.showFailed": "The file couldn’t be saved to your Downloads folder.",
  "viewer.close": "Close (Esc)",
  "viewer.when": "{day} at {time}",
  "viewer.inChat": "in {name}’s chat",
  "viewer.inThread": "in a thread",
  "viewer.deleted": "This file was deleted.",
  "viewer.loadFailed": "This file couldn’t be loaded.",
  "viewer.tryAgain": "Try again",
  "viewer.noPreview": "No preview for this type of file yet",
  "viewer.tools": "File tools",
  "viewer.zoomIn": "Zoom in (+)",
  "viewer.zoomOut": "Zoom out (−)",
  "viewer.zoomReset": "Fit to the window (0)",
  "viewer.percent": "{percent}%",
  "viewer.imageBroken": "This image can’t be shown here.",
  "viewer.imageTooLarge": "This image is too large to preview.",
  "viewer.findKey": isMac ? "Find (⌘F)" : "Find (Ctrl+F)",
  "viewer.findLabel": "Find in file",
  "viewer.findNone": "No results",
  "viewer.findCount": "{current} of {count}",
  "viewer.findPrevious": "Previous match (Shift+Enter)",
  "viewer.findNext": "Next match (Enter)",
  "viewer.findClose": "Close find (Esc)",
  "viewer.copyText": "Copy text",
  "viewer.pages": "Pages",
  "viewer.page": "Page {page}",
  "viewer.thumbnails": "Page thumbnails",
  "viewer.pdfFirstPages":
    "Showing the first {pages} of {total} pages. Download the file to see them all.",
  "viewer.pageFailed": "This page can’t be shown.",
  "viewer.pdfPassword": "This PDF is protected with a password.",
  "viewer.pdfInvalid": "This PDF can’t be shown. It may be damaged.",
  "viewer.text": "Text",
  "viewer.textCut":
    "Showing the first million characters. Download the file to see all of it.",
  "viewer.partial":
    "Showing the first million characters. Ask the agent to share the full file in chat.",

  "tool.running": "Running",
  "tool.details": "Details",
  "tool.output": "Output",
  "tool.copyOutput": "Copy output",
  "tool.showWhole": "Show the whole output ({size})",
  "tool.loadFailed": "Couldn’t load the whole output.",
  "tool.noOutput": "No output",
  "tool.noOutputYet": "No output yet",
  "tool.failed": "Failed",
  "tool.unchecked":
    "The app couldn’t check this input against the tool’s rules, so the connector checks it.",
  "reasoning.live": "Thinking…",
  "reasoning.done": "Thought process",
  "tool.shell.running": "Running a command",
  "tool.shell.done": "Ran a command",
  "tool.shell.failed": "Command failed",
  "tool.folderRules.running": "Reading folder rules",
  "tool.folderRules.done": "Read folder rules",
  "tool.folderRules.failed": "Couldn’t read folder rules",
  "tool.readFile.running": "Reading a file",
  "tool.readFile.done": "Read a file",
  "tool.readFile.failed": "Couldn’t read a file",
  "tool.readFile.runningOn": "Reading",
  "tool.readFile.doneOn": "Read",
  "tool.readFile.failedOn": "Couldn’t read",
  "tool.writeFile.running": "Writing a file",
  "tool.writeFile.done": "Wrote a file",
  "tool.writeFile.failed": "Couldn’t write a file",
  "tool.writeFile.runningOn": "Writing",
  "tool.writeFile.doneOn": "Wrote",
  "tool.writeFile.failedOn": "Couldn’t write",
  "tool.editFile.running": "Editing a file",
  "tool.editFile.done": "Edited a file",
  "tool.editFile.failed": "Couldn’t edit a file",
  "tool.editFile.runningOn": "Editing",
  "tool.editFile.doneOn": "Edited",
  "tool.editFile.failedOn": "Couldn’t edit",
  "tool.shareFile.running": "Sharing a file",
  "tool.shareFile.done": "Shared a file",
  "tool.shareFile.failed": "Couldn’t share a file",
  "tool.shareFile.runningOn": "Sharing",
  "tool.shareFile.doneOn": "Shared",
  "tool.shareFile.failedOn": "Couldn’t share",
  "tool.viewImage.running": "Viewing an image",
  "tool.viewImage.done": "Viewed an image",
  "tool.viewImage.failed": "Couldn’t view an image",
  "tool.viewImage.runningOn": "Viewing",
  "tool.viewImage.doneOn": "Viewed",
  "tool.viewImage.failedOn": "Couldn’t view",
  "tool.webSearch.running": "Searching the web",
  "tool.webSearch.done": "Searched the web",
  "tool.webSearch.failed": "Couldn’t search the web",
  "tool.searchChats.running": "Searching chats",
  "tool.searchChats.done": "Searched chats",
  "tool.searchChats.failed": "Couldn’t search chats",
  "tool.searchSkills.running": "Searching skills",
  "tool.searchSkills.done": "Searched skills",
  "tool.searchSkills.failed": "Couldn’t search skills",
  "tool.readChatItem.running": "Reading from a chat",
  "tool.readChatItem.done": "Read from a chat",
  "tool.readChatItem.failed": "Couldn’t read from a chat",
  "tool.saveRoutine.running": "Saving a routine",
  "tool.saveRoutine.done": "Saved a routine",
  "tool.saveRoutine.failed": "Couldn’t save a routine",
  "tool.listRoutines.running": "Listing routines",
  "tool.listRoutines.done": "Listed routines",
  "tool.listRoutines.failed": "Couldn’t list routines",
  "tool.deleteRoutine.running": "Deleting a routine",
  "tool.deleteRoutine.done": "Deleted a routine",
  "tool.deleteRoutine.failed": "Couldn’t delete a routine",
  "tool.postToChat.running": "Posting to the chat",
  "tool.postToChat.done": "Posted to the chat",
  "tool.postToChat.failed": "Couldn’t post to the chat",
  "tool.askUser.running": "Asking a question",
  "tool.askUser.done": "Asked a question",
  "tool.askUser.failed": "Couldn’t ask a question",
  "tool.withdrawCard.running": "Withdrawing a question",
  "tool.withdrawCard.done": "Withdrew a question",
  "tool.withdrawCard.failed": "Couldn’t withdraw a question",
  "tool.connectServer.running": "Proposing a connection",
  "tool.connectServer.done": "Proposed a connection",
  "tool.connectServer.failed": "Couldn’t propose a connection",
  "tool.describeTool.running": "Reading how a tool works",
  "tool.describeTool.done": "Read how a tool works",
  "tool.describeTool.failed": "Couldn’t read how a tool works",
  "tool.help.running": "Reading the YourTerms help",
  "tool.help.done": "Read the YourTerms help",
  "tool.help.failed": "Couldn’t read the YourTerms help",
  "tool.stopTask.running": "Stopping a background task",
  "tool.stopTask.done": "Stopped a background task",
  "tool.stopTask.failed": "Couldn’t stop a background task",
  "tool.memory.running": "Updating memory",
  "tool.memory.done": "Updated memory",
  "tool.memory.failed": "Couldn’t update memory",
  "tool.memory.unchanged": "Memory unchanged",
  "tool.skill.running": "Saving a skill",
  "tool.skill.done": "Saved a skill",
  "tool.skill.failed": "Couldn’t save a skill",
  "tool.installSkill.running": "Installing a skill",
  "tool.installSkill.done": "Installed a skill",
  "tool.installSkill.failed": "Couldn’t install a skill",
  "tool.skillRead.running": "Using the skill {name}",
  "tool.skillRead.done": "Used the skill {name}",
  "tool.skillRead.failed": "Couldn’t use the skill {name}",
  "tool.connector.running": "Calling {name} · {tool}",
  "tool.connector.done": "Called {name} · {tool}",
  "tool.connector.failed": "Couldn’t call {name} · {tool}",
  "tool.connector.status": "{name} · {status}",
  "tool.connectorNamed": "{title} ({name})",
  "tool.other.running": "Using {name}",
  "tool.other.failed": "Couldn’t use {name}",
  "tool.stoppedDoing": "Stopped {action}",
  "tool.interruptedDoing": "Interrupted while {action}",
  "work.notCleared":
    "may still hold something you asked to forget: skill ‘{name}’",
  "work.worked": "Worked",
  "work.workedFor": "Worked for {duration}",

  // The agent's menu, requests in the chat, the / picker and the lines.
  "agentMenu.open": "Agent details",
  "agentMenu.tabs": "Agent settings",
  "agentMenu.oneOn": "1 routine on",
  "agentMenu.on": "{count} routines on",
  "agentMenu.oneOff": "1 routine off",
  "agentMenu.off": "{count} routines off",
  "agentMenu.onAndOff": "Routines · {on} on, {off} off",
  "agentMenu.oneWaiting": "1 routine waiting",
  "agentMenu.waiting": "{count} routines waiting",
  "agentMenu.close": "Close",
  "agentMenu.loadFailed": "Couldn’t load",
  "agentMenu.unavailable":
    "The app isn’t connected to the agent host. You can make changes once it reconnects.",
  "appSettings.title": "Settings",
  "appSettings.open": "Settings…",
  "appSettings.shortcut": isMac ? "⌘," : "Ctrl+,",
  "appSettings.close": "Close settings",
  "appSettings.back": "Back to settings",
  "appSettings.profile": "Profile",
  "appSettings.general": "General",
  "appSettings.agents": "Agents",
  "appSettings.host": "Agent host",
  "appSettings.updates": "Updates",
  "update.version": "YourTerms {version}",
  "update.unsupported":
    "This copy of YourTerms doesn’t update itself. The app installed on Windows from a release does.",
  "update.checking": "Checking for updates…",
  "update.current": "No update available on this channel.",
  "update.check": "Check for updates",
  "update.downloading": "Downloading YourTerms {version} and checking it…",
  "update.downloadingPercent":
    "Downloading YourTerms {version} and checking it… {percent}%",
  "update.ready":
    "YourTerms {version} is ready. Select Restart to update to install it; your agents keep working on the agent host meanwhile.",
  "update.readyAway":
    "YourTerms {version} is ready. Select Restart to update to install it now; otherwise it installs once you’ve been away from the computer for 10 minutes and no message you haven’t sent has files attached.",
  "update.restart": "Restart to update",
  "update.installing": "Restarting to install YourTerms {version}…",
  "update.checkFailed":
    "Couldn’t check for updates. Check your internet connection and try again.",
  "update.downloadFailed": "Couldn’t download YourTerms {version}.",
  "update.installFailed":
    "Couldn’t start the installer for YourTerms {version}.",
  "update.unrecorded":
    "Couldn’t get YourTerms {version} ready to install, so nothing changed. Closing other programs that may be using YourTerms’ files can help; then select Try again.",
  "update.unfinished":
    "The update to YourTerms {version} didn’t finish. YourTerms won’t try it again by itself: select Try again to download it again.",
  "update.unread":
    "Updates are paused because YourTerms can’t read its update settings. It keeps trying by itself; closing other programs that may be using YourTerms’ files can help.",
  "update.verifyFailed":
    "The download of YourTerms {version} didn’t match what YourTerms signed, so it wasn’t installed.",
  "update.channel": "Release channel",
  "update.stable": "Stable",
  "update.stableHint":
    "The default. Gets selected releases, usually after a few days on Latest, so it’s more reliable.",
  "update.latest": "Latest",
  "update.latestHint": "Checks for the newest release, pre-releases included.",
  "update.automatic": "Automatic updates",
  "update.automaticHint":
    "Restarts YourTerms to install a downloaded update once you’ve been away from the computer for 10 minutes and no message you haven’t sent has files attached.",
  "update.icon.downloading": "Downloading update, {percent}%",
  "update.icon.downloadingUnknown": "Downloading update…",
  "update.icon.ready": "Restart to update to {version}",
  "update.icon.installing": "Restarting to update…",
  "update.icon.failed": "Couldn’t update to {version}. Click to try again.",
  "update.confirm.title": "Restart to update?",
  "update.confirm.description":
    "Files attached to messages you haven’t sent will be removed.",
  "update.confirm.restart": "Restart",
  "appSettings.name": "Your name",
  "appSettings.nameDescription":
    "Up to 64 characters. It names your messages and your picture.",
  "appSettings.modelHint":
    "Select agents to change their default model together. Existing threads keep their own model.",
  "appSettings.agentsUnavailable":
    "You can change the agents’ models once the agent host is connected again.",
  "appSettings.hidden": "Hidden",
  "appSettings.selectAll": "Select all",
  "appSettings.selected": "{count} selected",
  "appSettings.changeModel": "Change model…",
  "appSettings.retiring": "{model} ({provider}) retires on {day}.",
  "appSettings.retiringOne": "1 agent uses it by default.",
  "appSettings.retiringAgents": "{count} agents use it by default.",
  "appSettings.retiringThreads":
    "In threads that use this model, choose a replacement below the message box.",
  "appSettings.retiringRoutines":
    "For routines that use this model, choose a replacement under Routines in each agent’s details.",
  "appSettings.selectThem": "Select them",
  "appSettings.models": "Models",
  "appSettings.modelsHint":
    "Choose which models your agents can use. An agent keeps a model you turn off until you change it.",
  "appSettings.modelsUnavailable":
    "You can change keys and models once the agent host is connected again.",
  "appSettings.readsImages": "Reads images",
  "appSettings.modelsOn": "{on} of {total} on",
  "appSettings.allOn": "Turn all {count} on",
  "appSettings.allOff": "Turn all {count} off",
  "appSettings.allOnOf": "Turn all {count} {provider} models on",
  "appSettings.allOffOf": "Turn all {count} {provider} models off",
  "appSettings.showMore": "Show {count} more",
  "appSettings.showFewer": "Show fewer",
  "appSettings.searchNarrows":
    "Showing {shown} of {total}. Search to find the rest.",
  "appSettings.modelsOrigin":
    "Add a provider’s API key to use its models. The agent host keeps it encrypted and never shows it again.",
  "appSettings.keyField": "{provider} API key",
  "appSettings.keySave": "Save key",
  "appSettings.keySaved": "Key saved on the agent host",
  "appSettings.keyEnvironment": "Key set in the agent host’s environment",
  "appSettings.keyReplace": "Replace",
  "appSettings.keyReplaceOf": "Replace the {provider} key",
  "appSettings.keyRemove": "Remove",
  "appSettings.keyRemoveOf": "Remove the {provider} key",
  "appSettings.keyInvalid":
    "That isn’t an API key: keys have no spaces or accented letters. Copy the key again from your provider.",
  "appSettings.keyTooLong":
    "That’s longer than any API key: keys have at most 4,096 characters. Copy the key again from your provider.",
  "appSettings.keyRefused":
    "{provider} didn’t accept this key. Copy the key again from your {provider} account.",
  "appSettings.keyUnchecked":
    "This key couldn’t be checked with {provider}, so it wasn’t saved. Try again in a moment.",
  "appSettings.keyRemoveTitle": "Remove the {provider} key?",
  "appSettings.keyRemoveDescription":
    "Agents on {provider} models can’t reply until a key is added again. Their chats stay.",
  "appSettings.keyRemoveFallback":
    "Agents on {provider} models then use the key set in the agent host’s environment.",
  "appSettings.keyRemoveConfirm": "Remove key",
  "appSettings.pickerNote": "Change the default model for {count} agents.",
  "appSettings.pickerNoteOne":
    "Change the default model for the selected agent.",
  "appSettings.bulkTitle": "Change {count} agents to {model}?",
  "appSettings.bulkDescription":
    "{model}. Each agent uses it for the next reply in its chat and for new threads without earlier messages.",
  "appSettings.bulkConfirm": "Change models",
  "appSettings.bulkTargetsChanged":
    "Some of these agents were archived or deleted meanwhile. Check the count and confirm again.",
  "appSettings.bulkChanging": "Changing models…",
  "appSettings.bulkRefused":
    "The agent host didn’t change every agent’s model. Each one it refused says why under its row.",
  "appSettings.searchProvider": "Search {provider} models",
  "appSettings.showAllModels": "Show all {count} models",
  "appSettings.modelName": "Name",
  "appSettings.modelOn": "On",
  "appSettings.status": "Status",
  "appSettings.addressInUse": "Of the address in use:",

  "alias.title": "Workspace aliases",
  "alias.hint":
    "Give a model, provider and reasoning effort a shared name. Edit it to update the agents, routines and threads that use it.",
  "alias.add": "Add alias",
  "alias.edit": "Edit alias",
  "alias.editOf": "Edit {name}",
  "alias.showAll": "Show all {count} aliases",
  "alias.create": "Create alias",
  "alias.name": "Alias name",
  "alias.description": "When to use it (optional)",
  "alias.model": "Model and reasoning effort",
  "alias.remove": "Delete alias",
  "alias.removeTitle": "Delete “{name}”?",
  "alias.removeHint":
    "This removes the name from the model picker for everyone in this workspace.",
  "alias.review": "Review changes",
  "alias.loading": "Checking what uses this alias…",
  "alias.next": "Next page",
  "alias.summary": "Back to summary",
  "alias.details": "View details",
  "alias.viewExceptions": "View exceptions",
  "alias.exceptions": "Exceptions",
  "alias.apply": "Apply changes",
  "alias.back": "Back to editing",
  "alias.from": "From",
  "alias.to": "To",
  "alias.timing":
    "A reply in progress keeps its model. The new model takes over from the next reply. What the agent can access stays the same.",
  "alias.work": "Work using this alias",
  "alias.position": "{start} of {total}",
  "alias.range": "{start}–{end} of {total}",
  "alias.switch": "Will switch",
  "alias.stay": "Will stay",
  "alias.agentsCount": "Agents",
  "alias.routinesCount": "Routines",
  "alias.threadsCount": "Threads",
  "alias.blockedOne":
    "A queued message is too long for the new model. To keep this conversation on the alias, wait for the agent to read it and review again.",
  "alias.blockedMany":
    "The new model’s message limit blocks {count} changes. To keep that work on the alias, wait for the agents to read the queued messages and review again.",
  "alias.adaptedOne":
    "In 1 conversation, the new model can read a long answer to the agent’s question in parts. No need to resend it.",
  "alias.adaptedMany":
    "In {count} conversations, the new model can read long answers to agent questions in parts. No need to resend them.",
  "alias.blockedInherited":
    "This routine keeps the agent’s model because a queued message in the main chat is too long for the new model.",
  "alias.threads": "Include existing threads",
  "alias.exclusions":
    "Excluded threads keep their current model and effort and stop following this alias.",
  "alias.empty": "Nothing uses this alias yet.",
  "alias.agent": "Agent",
  "alias.thread": "Thread",
  "alias.routine": "Routine",
  "alias.inherited": "Uses agent default",
  "alias.archived": "Archived",
  "alias.excluded": "Excluded",
  "alias.reference":
    "A long answer to the agent’s question will be available to the new model in parts. You don’t need to send it again.",
  "alias.blocked":
    "A queued message is too long for the new model. Apply now to leave this conversation on its current model outside the alias, or wait for the agent to read the message and review again.",
  "alias.limit":
    "This workspace has reached its alias limit. Delete an unused alias to add another.",
  "alias.nameTaken":
    "This workspace already has an alias with that name. Choose another name.",
  "alias.inUse":
    "An agent, routine or thread still uses this alias. Change its model before deleting the alias.",
  "alias.busy": "YourTerms can’t change this alias yet. Try again in a moment.",
  "alias.changed":
    "This alias changed while you were editing it. Close this window and open the alias again.",
  "alias.reselect": "This alias changed or was removed. Choose a model again.",
  "alias.reviewAgain":
    "The work using this alias changed. Review the changes again.",
  "alias.unavailable":
    "That choice is no longer available. Choose a model again.",
  "settings.tab": "Settings",
  "settings.instructions": "Instructions (optional)",
  "settings.instructionsHint":
    "Describe this agent’s job and any rules it should follow across tasks.",
  "settings.loadingInstructions": "Loading instructions…",
  "settings.advanced": "Advanced",
  "settings.advancedHint":
    "Saved changes apply from the next reply. Even with Saved memory or Skills off, commands the agent runs can still read or change its memory and skill files.",
  "settings.memory": "Saved memory",
  "settings.memoryHint":
    "Let the agent remember and use facts and preferences across tasks.",
  "settings.skills": "Skills",
  "settings.skillsHint":
    "Let the agent use and save methods for repeated tasks.",
  "settings.learning": "Automatic learning",
  "settings.learningHint":
    "Let the agent update memory and skills on its own. Turning this off discards automatic updates in progress. You can still ask it to save a preference with Saved memory on or a method with Skills on.",
  "settings.routines": "Manage routines in chat",
  "settings.routinesHint":
    "Let the agent list, create, edit or delete routines in chat. Existing routines keep running if you turn this off.",
  "settings.conversationSearch": "Conversation search",
  "settings.conversationSearchHint":
    "Let the agent search its chat and threads by keyword. With search off, it can still use the current conversation.",
  "settings.save": "Save changes",
  "settings.model": "Model",
  "settings.modelHint":
    "The default for this chat and new threads without earlier messages. Existing threads keep their own model.",
  "settings.modelGone": "{id} (no longer offered)",
  "newAgent.modelOff":
    "No model that can run an agent is turned on. Turn one on in Settings › Models, then try again.",
  "settings.modelOff":
    "That model was turned off on the Models page. Choose another.",
  "modelPicker.title": "Choose a model",
  "modelPicker.use": "Use model",
  "modelPicker.inherit": "Use agent default",
  "modelPicker.aliases": "Workspace aliases",
  "modelPicker.unavailableEffort":
    "This model no longer offers the selected reasoning effort. Choose a different effort or model.",
  "modelPicker.agentEffort":
    "This model no longer offers the selected reasoning effort. Choose another effort or model in the agent’s Settings.",
  "modelPicker.effort": "Reasoning effort",
  "modelPicker.effort.default": "Default",
  "modelPicker.effort.none": "Off",
  "modelPicker.effort.low": "Low",
  "modelPicker.effort.medium": "Medium",
  "modelPicker.effort.high": "High",
  "modelPicker.effort.xhigh": "Extra high",
  "modelPicker.effort.max": "Maximum",
  "modelPicker.providerChange": "Switch to {provider}?",
  "modelPicker.freshHistory":
    "The new thread starts without earlier messages. {provider} may receive the agent’s instructions, memory, skills and material the agent finds in chats, files or earlier routine results.",
  "modelPicker.history":
    "{provider} may receive earlier messages, the agent’s instructions, memory, skills and material the agent finds in chats, files or earlier routine results.",
  "modelPicker.background":
    "Your agent may also send this information to write titles and summaries or update its memory and skills.",
  "modelPicker.summarise":
    "This model has less room for context. The previous model may summarise earlier messages first.",
  "modelPicker.lessContext":
    "With less room for context, the agent may summarise messages sooner.",
  "modelPicker.losesImages": "This model can’t read images.",
  "modelPicker.earlierImages":
    "This model can’t read images. Earlier images stay in the chat, but the model won’t see them.",
  "modelPicker.largeImages":
    "Earlier images that exceed this model’s limits stay in the chat. The model won’t see them.",
  "modelPicker.main":
    "Changing the model, effort or alias here moves your draft and files to a new thread. To change this chat’s model, use the agent’s Settings.",
  "modelPicker.thread":
    "The change applies to this thread from the next reply. A reply in progress keeps its model.",
  "modelPicker.fresh": "Choose a model for this new thread.",
  "modelPicker.branch":
    "The new thread includes the conversation up to the selected message.",
  "modelPicker.pending": "Next reply",
  "modelPicker.threadOnly": "This thread",
  "modelPicker.button": "Choose a model. {selection}",
  "modelPicker.nextReply": "Current reply · {current}. Next reply · {next}.",
  "modelPicker.routine":
    "Change the model for this routine and its thread from the next reply.",
  "modelPicker.routineDefault": "Agent default",
  "modelPicker.routineThread":
    "The next run uses the thread’s model ({selection}).",
  "modelPicker.search": "Search models",
  "modelPicker.option": "{name} · {size}, {provider}",
  "modelPicker.more": "{count} more models",
  "modelPicker.moreOne": "1 more model",
  "modelPicker.none": "No matching models",
  "modelPicker.noneManage":
    "No matching models are turned on. Choose Manage models… to turn more on.",
  "modelPicker.fewer": "Show fewer",
  "modelPicker.cap": "{count} more: search to narrow them",
  "modelPicker.notForAgents": "Not for agents",
  "modelPicker.notForAgentsWhy":
    "This model can’t use the tools your agent needs on this provider.",
  "modelPicker.manage": "Manage models…",
  "modelPicker.retiring": "Retiring",
  "modelPicker.context": "Context",
  "modelPicker.tokens": "{size} tokens",
  "modelPicker.reads": "Reads",
  "modelPicker.text": "Text",
  "modelPicker.textImages": "Text, images",
  "modelPicker.retires": "Retires",
  "settings.compactAt": "Compact automatically at",
  "settings.compactWhenFull": "When full (default)",
  "settings.compactAtTokens": "{size} tokens",
  "settings.compactAtHint": "A lower limit summarises older messages sooner.",
  "settings.compactAtCapped":
    "This model compacts at {limit} tokens, before {chosen}. A lower limit summarises older messages sooner.",
  "settings.modelReadsLess":
    "A queued message is too long for this model. Wait for the agent to read it or withdraw the message, then try again.",
  "discard.title": "Discard changes?",
  "discard.description": "Your changes haven’t been saved.",
  "discard.keepEditing": "Keep editing",
  "discard.confirm": "Discard",
  "agentMenu.ask": "Ask {name}…",
  "memory.tab": "Memory",
  "memory.description":
    "{name} uses saved facts and preferences across tasks. Ask {name} in chat to remember, change or forget something.",
  "memory.disabled":
    "You can still read what {name} remembers. To let {name} use or update it, turn on Saved memory under Settings › Advanced.",
  "memory.open": "What {name} remembers",
  "memory.empty": "Nothing remembered yet",
  "memory.editMessage": "Update your memory to ",
  "routines.tab": "Routines",
  "routines.description":
    "Routines run tasks on a schedule. Ask the agent in chat to set up or change a routine.",
  "routines.loading": "Loading routines…",
  "routines.empty": "No routines yet",
  "routines.emptyHint":
    "Ask {name} in chat to set a routine, such as “Every Monday at 9:00, list the open invoices.”",
  "routines.whenPaused": "{when} · Paused",
  "routines.whenWaiting": "{when} · Waiting for your answer",
  "routines.line": "Routine",
  "routines.stateAsked": "Asked for your input",
  "routines.lineDeleted": "This routine was deleted",
  "routines.whenSignIn": "{when} · Waiting for you to sign in",
  "routines.failedOnce": "1 failed run",
  "routines.failedRuns": "{count} failed in a row",
  "routines.whenFailing": "{when} · Failing ({count} in a row)",
  "routines.whenArchived": "{when} · Paused while {name} is archived",
  "routines.whenFinished": "{when} · No further runs scheduled",
  "routines.whenNext": "{when} · Next {next}",
  "routines.whenCapped": "{when} · Hourly run limit reached",
  "routines.limit": "Limit reached",
  "routines.ended": "Schedule ended",
  "routines.on": "On",
  "routines.off": "Off",
  "routines.disabled":
    "Existing routines keep running. To manage routines in chat, turn on Manage routines in chat under Settings › Advanced.",
  "routines.active": "{name} runs on its schedule",
  "routines.changeFailed": "Couldn’t change routine",
  "routines.instruction": "Instruction",
  "routines.whenToRun": "When to run",
  "routines.reports": "Reports in the chat",
  "routines.reportsEvery": "Every run",
  "routines.reportsAttention":
    "Only when something is new or needs your attention",
  "routines.pause": "Pause",
  "routines.resume": "Resume",
  "routines.test": "Test",
  "routines.testing": "Running…",
  "routines.testNote":
    "A test run performs real work, as a scheduled run does.",
  "routines.testFailed": "Couldn’t start the run",
  "routines.stillRunning":
    "This thread is busy. Check it for requests or wait for the agent to finish.",
  "routines.edit": "Edit in chat",
  "routines.editMessage": "Edit your routine: “{name}” ",
  "routines.actions": "More actions for {name}",
  "routines.deleteTitle": "Delete {name}?",
  "routines.deleteDescription":
    "This deletes the routine’s schedule, run history and thread, including your replies. Reports already in the chat stay there. This can’t be undone.",
  "routines.deleteAction": "Delete routine",
  "routines.keep": "Keep routine",
  "routines.history": "Run history",
  "routines.historyLoading": "Loading runs…",
  "routines.noRuns": "No runs yet. The first is {next}.",
  "routines.noRunsPaused": "No runs yet.",
  "routines.running": "Running",
  "routines.completed": "Completed",
  "routines.failed": "Failed",
  "routines.missed": "Didn’t run",
  "routines.stateQuiet": "Nothing needed you",
  "routines.endStopped": "Stopped",
  "routines.endTimeLimit": "Stopped after an hour, the most a run may take",
  "routines.endHostStopped": "The agent host stopped before the run finished",
  "routines.endStepLimit": "Stopped after the maximum number of steps",
  "routines.endOutputLimit": "The reply stopped at its maximum length",
  "routines.endNoReply": "Finished without a reply",
  "routines.showMore": "Show more",
  "routines.moreFailed": "Couldn’t load more runs",
  "routines.missedReason": "The agent host was off when the run was due",
  "routines.missedBusy": "The agent was still working in the routine’s thread",
  "routines.missedWaiting":
    "The agent was waiting for your answer in the routine’s thread",
  "routines.missedArchived": "The agent was archived when the run was due",
  "routines.missedSignIn": "A connection needed you to sign in",
  "routines.stillRunningDelete":
    "A run of this routine is still going. Try again when it ends.",
  "routines.scheduleUnreadable":
    "This routine’s schedule can’t be read any more. Ask the agent in chat to set it again.",
  "routines.capped": "Hourly run limit reached. Try again in an hour.",
  "routines.waiting":
    "Answer or close each request in the routine’s thread before another run can start.",
  "routines.span": "{from} to {to}",
  "routines.whenZone": "{when} ({zone} time)",
  "routines.manual": "Test",
  "routines.manualRunNow": "Run now",
  "routines.runNow": "Run now",
  "routines.openRunLine": "Open the routine’s thread at this run, {line}",
  "routines.summaryLabel": "Routine:",

  "skills.tab": "Skills",
  "skills.description":
    "A skill tells {name} how to do a task. For some skills, you need to ask by name. {name} can choose the rest. To pick a skill, type / at the start of a message.",
  "skills.disabled":
    "You can still read and remove skills here. To let {name} use or update them, turn on Skills under Settings › Advanced.",
  "skills.loading": "Loading skills…",
  "skills.more": "Show more",
  "skills.empty": "No skills yet",
  "skills.gone": "This skill is no longer available.",
  "skills.new": "New skill",
  "skills.newHint": "Describe the task or attach a skill file in chat.",
  "skills.newMessage": "Create a skill for ",
  "skills.ask": "Ask {name} to update {skill}…",
  "skills.editMessage": "Update your “{name}” skill to ",
  "skills.remove": "Remove {name}",
  "skills.removeTitle": "Remove {name}?",
  "skills.removeDescription":
    "Removing the skill deletes its folder and files from {agent}’s computer. This can’t be undone.",
  "skills.removeAction": "Remove skill",
  "skills.keep": "Keep skill",

  "learning.tab": "Change history",
  "learning.description":
    "Up to 50 changes the agent made to memory and skills in the past 30 days, newest first.",
  "learning.loading": "Loading changes…",
  "learning.empty": "No recent changes to memory or skills",
  "learning.more": "Show older changes",
  "learning.both": "Memory and skills",
  "learning.skill": "Skill · {name}",
  "learning.automatic": "Automatic learning · {when}",
  "learning.requested": "Saved on request · {when}",
  "learning.before": "Before this change",
  "learning.after": "After this change",
  "learning.absent": "No file",
  "learning.emptyFile": "Empty file",
  "learning.show": "Show changes",
  "learning.undo": "Undo change…",
  "learning.title": "Undo the change from {when}?",
  "learning.restore": "Undo restores the previous version of each file.",
  "learning.remove": "Undo removes only what this change added.",
  "learning.mixed":
    "Undo removes what this change added and restores the previous version of any file that was already there.",
  "learning.effect":
    "{action} Earlier messages stay in place. Until the agent summarises a chat or thread, it may still use the change you undo.",
  "learning.keep": "Keep change",
  "learning.confirm": "Undo change",
  "learning.working": "Undoing…",
  "learning.undone": "Undone",
  "learning.conflict":
    "Undo would overwrite a later edit, so nothing was undone. Ask the agent in chat to make the correction.",
  "learning.gone":
    "This change is no longer available. History keeps the last 50 changes for up to 30 days.",

  "connections.tab": "Connections",
  "connections.description":
    "Apps and data this agent can use, through MCP servers.",
  "connections.connectedOneTool": "Connected · 1 tool",
  "connections.connectedTools": "Connected · {count} tools",
  "connections.actions": "More actions for {name}",
  "connections.removeItem": "Remove connection…",
  "connections.loading": "Loading connections…",
  "connections.empty": "No connections yet",
  "connections.add": "Add connection…",
  "connections.needsSignIn": "Sign-in required",
  "connections.failed": "Couldn’t connect",
  "connections.tools": "Tools",
  "connections.signIn": "Sign in",
  "connections.signingIn": "Continue in your browser to sign in…",
  "connections.signInFailed": "Sign-in didn’t finish. Try again.",
  "connections.removeTitle": "Remove {name}?",
  "connections.removeDescription":
    "Nothing new can use the keys and sign-in saved for this connection, and the agent host tries to delete them.",
  "connections.removeAction": "Remove connection",
  "connections.keep": "Keep connection",
  "connections.changeFailed": "Couldn’t change the connection",
  "connections.invalid":
    "This agent already has a connection with this name. Choose another name.",
  "addServer.title": "Add connection",
  "addServer.description":
    "Connect {name} to an app or service through its MCP server.",
  "addServer.name": "Name",
  "addServer.nameHint":
    "Up to 64 characters: letters, digits, - and _. Each connection of this agent needs its own name.",
  "addServer.nameInvalid":
    "Use only letters, digits, - and _, up to 64 characters.",
  "addServer.urlInvalid":
    "Enter the server’s full address, such as https://example.com/mcp.",
  "addServer.headersInvalid":
    "Each line needs a header name, then a colon. The value after the colon can be empty.",
  "addServer.envInvalid":
    "Each line needs a variable name, then =. The value after = can be empty.",
  "addServer.headerName":
    "A header name can only use letters, digits and ! # $ % & ' * + - . ^ _ ` | ~, with no spaces.",
  "addServer.envName":
    "A variable name can only use letters, digits and _, and can’t start with a digit.",
  "addServer.type": "Server",
  "addServer.http": "Address",
  "addServer.stdio": "Command on the agent’s computer",
  "addServer.url": "Server address",
  "addServer.headers": "Headers (optional)",
  "addServer.headersHint":
    "One per line, as Name: value. The values are kept on the agent host; afterwards this app shows only the header names.",
  "addServer.clientId": "OAuth client ID (optional)",
  "addServer.clientSecret": "OAuth client secret (optional)",
  "addServer.clientHint":
    "Only for a server that needs your own registered app to sign in.",
  "addServer.command": "Command",
  "addServer.args": "Arguments (optional)",
  "addServer.argsHint": "One per line",
  "addServer.env": "Environment variables (optional)",
  "addServer.envHint":
    "One per line, as NAME=value. The command runs on the agent’s computer, so the agent can read these values.",
  "addServer.add": "Add connection",
  "addServer.adding": "Adding…",
  "addServer.failed": "Couldn’t add connection",
  "request.question": "Question from the agent",
  "request.questions": "Questions from the agent",
  "request.questionSteps": "Questions",
  "request.answeredStep": "{header}, answered",
  "request.submit": "Submit",
  "request.next": "Next",
  "request.sendAnswers": "Send answers",
  "request.answerField": "Your answer",
  "request.otherAnswer": "Or type your own answer",
  "request.sendAnswer": "Send answer",
  "request.answered": "Answered",
  "request.by": "{outcome} by {name}",
  "request.answeredWith": "{outcome}: {answer}",
  "request.showWhole": "Show the whole answer ({size})",
  "request.loadFailed": "Couldn’t load the whole answer.",
  "request.answer": "Answer",
  "request.reviewConnection": "Review connection",
  "request.lineQuestion": "Asked you a question:",
  "request.lineQuestions": "Asked you {n} questions:",
  "request.lineConnect": "Proposed a connection:",
  "request.skip": "Skip",
  "request.skipped": "Skipped",
  "request.withdrawn": "Withdrawn by the agent",
  "request.connect": "Proposed connection",
  "request.connectAction": "Add connection…",
  "request.connected": "Connected",
  "request.added": "Connection added",
  "request.addedNeedsSignIn":
    "Connection added. To finish, open Connections and choose Sign in.",
  "request.addedFailed": "Connection added, but it couldn’t connect yet.",
  "request.openConnections": "Open Connections",
  "request.notTold": "Connection added, but the agent wasn’t told.",
  "request.notSentYet": "Connection added. The agent hasn’t been told yet.",
  "request.unknownIfTold":
    "Connection added. It isn’t known whether the agent was told.",
  "request.tellAgain": "Tell the agent again",
  "request.tell": "Tell the agent",
  "request.decline": "Decline",
  "request.declined": "Declined",
  "request.failed": "Answer not sent",
  "request.closeFailed": "Not closed",
  "request.closed": "This request was already answered or closed.",
  "requests.closeAll": "Close all",
  "requests.box": "Open requests",
  "requests.question": "Question",
  "requests.questions": "Questions",
  "requests.approval": "Approval",
  "requests.position": "{i} of {n}",
  "requests.previous": "Previous question",
  "requests.next": "Next question",
  "requests.skipSet": "Skip these questions",
  "requests.oneQuestion": "1 question",
  "requests.someQuestions": "{n} questions",
  "requests.oneConnection": "1 connection",
  "requests.someConnections": "{n} connections",
  "closeAll.titleOne": "Close 1 open request?",
  "closeAll.title": "Close {n} open requests?",
  "closeAll.question": "The question is skipped, and the agent is told.",
  "closeAll.questions":
    "The questions are skipped, and the agent is told of each.",
  "closeAll.connection": "The connection is declined, and the agent is told.",
  "closeAll.connections":
    "The connections are declined, and the agent is told of each.",
  "closeAll.both":
    "Each question is skipped and each connection declined, and the agent is told of each.",
  "closeAll.questionLabel": "Question:",
  "closeAll.connectionLabel": "Connection:",
  "closeAll.inThread": "In {title}",
  "closeAll.list": "What Close all closes",
  "closeAll.closing": "Closing…",
  "wake.finished": "finished",
  "wake.earlier": "{n} more on an earlier page",
  "wake.ended": "ended",
  "wake.arrived": "arrived",
  "wake.tasks": "{n} background tasks",
  "wake.update": "An update",
  "wake.updates": "{n} updates",
  "chat.reacted": "{names} reacted with {emoji}",

  "task.running": "Running in the background",
  "task.completed": "Finished",
  "task.failed": "Failed",
  "task.failedCode": "Failed · exit code {code}",
  "task.stoppedByUser": "Stopped",
  "task.stoppedByAgent": "Stopped by the agent",
  "task.timeLimit": "Stopped at its time limit",
  "task.outputLimit": "Stopped: its output passed 100 MB",
  "task.idleLimit": "Stopped: the server stopped responding",
  "task.archived": "Stopped when the chat was archived",
  "task.lost": "Stopped when the host lost touch with it",
  "task.lostRunning":
    "Its stop couldn’t be confirmed, so it may still be running",
  "task.callLost": "Lost: no answer came from the server",
  "task.stop": "Stop",
  "task.stopNamed": "Stop “{title}”",
  "task.stopFailed": "Not stopped",
  "task.stopping": "Stopping…",
  "tasks.stopAll": "Stop all",
  "followUp.list": "Messages waiting to send",
  "followUp.nextStep": "Sends at the next step",
  "followUp.queued": "Sends after this reply",
  "followUp.withdraw": "Withdraw",
  "followUp.sendNow": "Send now",
  "followUp.edit": "Edit",
  "followUp.remove": "Remove",
  "followUp.gone": "That message was already sent or withdrawn.",
  "followUp.returned": "Not sent",
  "followUp.noRoom":
    "Its files don’t fit beside the files in the message box. Send or remove those first.",
  "slash.label": "Commands and skills",
  "slash.commands": "Commands",
  "slash.skills": "Skills",
  "slash.loading": "Loading skills…",
  "slash.failed": "Couldn’t load skills",
  "slash.noMatches": "No commands or skills match “{query}”",
  "slash.compact":
    "Make room for the AI model now, from older tool output and earlier messages",
  "slash.context": "See how much room this chat has left with the AI model",
  "slash.thread": "Start a thread with this message",
  "slash.memory": "View what {name} remembers",
  "slash.skillsTab": "Browse {name}’s skills",
  "slash.connections": "Manage {name}’s connections and their tools",
  "system.reviewed": "{name} {did}.",
  "system.reviewMemory": "updated its memory",
  "system.reviewSkillCreated": "created the skill ‘{name}’",
  "system.reviewSkillUpdated": "updated the skill ‘{name}’",
  "line.memoryUpdated": "Memory updated",
  "line.skillCreated": "Skill ‘{name}’ created",
  "line.skillUpdated": "Skill ‘{name}’ updated",
  "line.skillNotCleared":
    "Skill ‘{name}’ may still hold something you asked to forget",
  "line.compacting": "Compacting context…",
  "line.compacted": "Earlier messages summarised",
  "line.nothingToSummarise": "Nothing to summarise yet",
  "line.notCompacted": "Earlier messages not summarised",
  "line.compactionStopped": "Compaction stopped",
  "meter.label": "Context used",
  "context.open": "Context, {percent}% used",
  "context.openUncounted": "Context, not counted yet",
  "context.uncounted": "Not counted yet",
  "context.modelUnavailable":
    "Can’t be counted: this chat’s model isn’t available",
  "context.openNear": "Context, {percent}% used, compacts soon",
  "context.percent": "{percent}% used",
  "context.title": "Context",
  "inspect.latest": "Inspect latest reply…",
  "inspect.reply": "Inspect reply…",
  "inspect.title": "Reply context",
  "inspect.description":
    "Your agent may call the model several times for one reply. Open a call to see what the agent sent. The latest call appears first.",
  "inspect.loading": "Loading details…",
  "inspect.error": "Couldn’t load the details.",
  "inspect.noCalls": "No model calls recorded. Try inspecting another reply.",
  "inspect.noParts": "No sources recorded for this call. Try another call.",
  "inspect.previous": "Previous page",
  "inspect.next": "Next page",
  "inspect.call.reply": "Reply",
  "inspect.call.summary": "Summary",
  "inspect.call.review": "Automatic learning",
  "inspect.call.title": "Thread title",
  "inspect.status.finished": "Finished",
  "inspect.status.failed": "Failed",
  "inspect.status.running": "In progress",
  "inspect.milliseconds": "{duration} ms",
  "inspect.seconds": "{duration} s",
  "inspect.requested": "Requested",
  "inspect.confirmed": "Confirmed",
  "inspect.provider": "Provider",
  "inspect.model": "Model",
  "inspect.effort": "Reasoning effort",
  "inspect.default": "Default",
  "inspect.unknown": "Not reported",
  "inspect.tokens": "Tokens",
  "inspect.inputTokens": "Input",
  "inspect.outputTokens": "Output",
  "inspect.reasoningTokens": "Reasoning",
  "inspect.cacheRead": "Cache read",
  "inspect.cacheWrite": "Cache write",
  "inspect.parts": "Sources, actions and results",
  "inspect.unavailable": "Text unavailable",
  "inspect.part.instructions": "Instructions",
  "inspect.part.memory": "Memory",
  "inspect.part.skills": "Skills",
  "inspect.part.history": "Chat history",
  "inspect.part.summary": "Summary",
  "inspect.part.tools": "Tools",
  "inspect.part.action": "Action",
  "inspect.part.result": "Result",
  "inspect.part.cut": "Omitted",
  "inspect.part.other": "Other",
  "context.used": "{tokens} of {window} tokens",
  "context.row.used": "Used",
  "context.row.free": "Free until it compacts",
  "context.row.past": "Past this agent’s limit",
  "context.row.reply": "Room for the reply",
  "context.row.replyReserve": "Reply and provider reserve",
  "context.row.margin": "Safety margin",
  "context.compactsAt": "Compacts at {limit}",
  "compactError.providerUnreachable":
    "Couldn’t reach the AI model. Check the internet connection, then use Compact chat again.",
  "compactError.providerOutOfCredit":
    "The AI model’s account is out of credit. Add credit with the model provider, then use Compact chat again.",
  "compactError.contextTooLong":
    "The earlier part of this chat is too long for the AI model to summarise. Choose a model with a larger context or start a new thread.",
  "compactError.providerError":
    "The AI model didn’t write a usable summary. Use Compact chat to try again.",
  "compactError.internalError":
    "Something went wrong while compacting. Use Compact chat to try again.",
  "context.waitForReply": "Waits until the reply ends",
  "context.compactHint": "Summarises older messages to free up space",
  "context.compact": "Compact chat",
  "context.notCompacted": "Couldn’t start compacting",
  "context.busy": "The chat started working. Try again once it’s done.",
  "context.latestTooLong":
    "The latest message is too long for this AI model to keep when compacting. Choose a model with a larger context, or send a new message first.",
} as const;

export type MessageKey = keyof typeof en;

/** The text for `key`, with each `{name}` replaced by its value in `params`. */
export function t(
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const text: string = en[key];
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] === undefined ? match : String(params[name]),
  );
}

/** The catalogue may have changed since the member chose. The host uses one code for all
 * unavailable choices, so check the selection again before giving a general reason. */
export function modelChangeFailure(
  reply: Exclude<RunnerReply<ClientMethod>, { outcome: "result" }>,
  selection: ModelSelection | undefined,
  { models, aliases }: Pick<RunnerState, "models" | "aliases">,
  archived: MessageKey = "error.changeArchived",
): MessageKey {
  if (reply.outcome === "error") {
    if (reply.error.code === errorCodes.model_unavailable)
      return selectionIssue(selection, models, aliases) ?? "alias.unavailable";
    // A thread can be archived on its own. An agent and its routines share one archive.
    if (reply.error.code === errorCodes.thread_archived) return archived;
    // Card answers can travel by reference. A queued message must fit the chosen model.
    if (reply.error.code === errorCodes.text_too_long)
      return "settings.modelReadsLess";
  }
  return failure(reply);
}

/** Why a request that changes something did not: refused, not sent, or unanswered. */
export function failure(
  reply: Exclude<RunnerReply<ClientMethod>, { outcome: "result" }>,
): MessageKey {
  if (reply.outcome === "error")
    return requestErrorKey(reply.error.code, "change");
  return reply.outcome === "notSent" ? "host.notConnected" : "host.noAnswer";
}

/**
 * The text for a request the runner refused, a send or a change to a chat; its own message is
 * never shown.
 */
export function requestErrorKey(
  code: number,
  request: "change" | { text: string; parent?: MessageRef },
): MessageKey {
  switch (code) {
    case errorCodes.not_found:
      return request !== "change" && request.parent
        ? "thread.cannotContinue"
        : "host.notFound";
    case errorCodes.thread_busy:
      return "error.threadBusy";
    case errorCodes.thread_archived:
      return request === "change"
        ? "error.changeArchived"
        : "error.threadArchived";
    case errorCodes.model_unavailable:
      return "error.modelUnavailable";
    // Longer than the model reads at once: on a host the long part can go in a file.
    case errorCodes.text_too_long:
      return "host.textTooLong";
    case errorCodes.follow_ups_full:
      return "error.followUpsFull";
    case errorCodes.primary_agent:
      return "agent.primaryFirst";
    // Both the window's length check and the host's check of the original message use this code.
    case errorCodes.invalid_params:
      if (request === "change") return "error.changeInvalid";
      if (request.text.length > MAX_TEXT_LENGTH) return "error.messageTooLong";
      return request.parent ? "thread.cannotContinue" : "error.sendInvalid";
    default:
      return "host.error";
  }
}

/** The text for a failed turn's error; its own message is never shown. */
export const turnErrorKey: Record<TurnError["code"], MessageKey> = {
  provider_auth_failed: "turnError.providerAuthFailed",
  provider_rate_limited: "turnError.providerRateLimited",
  provider_out_of_credit: "turnError.providerOutOfCredit",
  provider_unreachable: "turnError.providerUnreachable",
  context_too_long: "turnError.contextTooLong",
  provider_error: "turnError.providerError",
  internal_error: "turnError.internalError",
};

/**
 * The text for a failed Compact turn's error: Compact's own outcome, pointing back to Compact
 * where trying again can help, never to sending a message.
 */
export const compactErrorKey: Record<TurnError["code"], MessageKey> = {
  provider_auth_failed: "turnError.providerAuthFailed",
  provider_rate_limited: "turnError.providerRateLimited",
  provider_out_of_credit: "compactError.providerOutOfCredit",
  provider_unreachable: "compactError.providerUnreachable",
  context_too_long: "compactError.contextTooLong",
  provider_error: "compactError.providerError",
  internal_error: "compactError.internalError",
};

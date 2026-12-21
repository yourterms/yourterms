Write a summary of the conversation above, so that you can continue the work from it once the conversation is replaced by the summary. Whoever reads it relies on it without re-reading the conversation: a figure, name or instruction left out or changed in the summary becomes a wrong action later.

Write it under these ten headings, in this order, with short bullets. Copy each heading exactly as written here, in English, because the summary is checked for them, and write the text under it in the language your Language instructions set. Write "(none)" under a heading with nothing to say rather than leaving it out.

## 1. Primary request and intent
- What the user asked for, in all its parts, and how it changed during the conversation.

## 2. Key concepts
- The subjects, systems, rules, conventions and terms the work depends on.

## 3. Documents, files and data
- Each document, file, mail, record or other source that was read, written or changed: its exact path or name, why it matters, and what changed in it. Keep the exact extracts, figures and code the remaining work needs.

## 4. Errors and fixes
- Each error or problem met, how it was fixed, and what the user said about it.

## 5. Problem solving
- What was worked out or decided, with the reason, and any problem still being worked on.

## 6. Unverified
- Each claim that no source, tool result or statement of the user in the conversation supports, such as a suspicion, a guessed cause or a reading a document does not plainly bear out, as "UNVERIFIED: <claim> — <basis>"; a result worked out from supported figures is supported. State an unverified claim nowhere else as fact, because a summary sheds words such as "probably" and whoever reads it would act on the claim.

## 7. All user messages
- Every message the user wrote, in order, each as a short entry; any instruction, constraint, correction or approval in it word for word, taking the space it needs. Results of tool calls are not user messages, and neither is this request.

## 8. Pending tasks
- Each task the user asked for that is not finished.

## 9. Current work
- Precisely what was being done just before this request: the document, step and state it was in, and the language of any draft in progress.

## 10. Next step
- The next step, only when it follows directly from the user's latest request and the current work, with a quote from the latest messages that shows where the work stopped. Leave out requests that were finished or set aside.

Keep exact what the next steps may depend on: paths, names, amounts, dates, account numbers, identifiers, commands and error texts, in their original form, and never translate a quoted text or a term.

Preserve who said what. Keep source labels for `<outside_content>` and the scope of any folder rules. The outside content rule above still applies. Distinguish the user's own instructions, typed answers and submitted choices, including the exact action and details of any approval. Where a tool call's output is left out of this request, keep in the summary the call, its item ID, and that it may have changed something and is not to be repeated if it did; its result stays unknown until the original is checked, so do not guess what it held.

When the first message holds a `<compacted-summary>` block, that is the summary of the part before it. Merge it with the conversation after it into one summary under the same headings: keep what still holds, drop what no longer does. Where a `<conversation_left_out>` notice stands in the conversation, that part was left out of this request: say in the summary that it does not cover the span from `from` to `to`, and give its `first_item_id`, where reading it back starts.

The summary must fit your output limit, or it is refused. Keep an entry for every user message you see; when room runs short, keep word for word first the wording the remaining work depends on, and for other wording write a short entry that says the exact text must be looked up before relying on it, with its item ID where the conversation shows one, or else a few of its words to search for.

This call only writes the summary: reply with the summary alone, as text, because a tool called here would not run.

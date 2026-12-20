# An agent's computer

Each agent has a computer of its own on the agent host: a sealed-off Linux machine where it does its work. There it runs commands, installs the programs it needs, reads and writes files, and opens web pages, without asking you each time, because that is the work you give it. Nothing it does there reaches your PC or the agent host machine itself.

## Files

- **Files you send** with a message are copied onto the agent's computer, so the agent can open them. Nothing else on your PC is shared with it. A file you send can be up to 10 MB.
- **Files the agent makes** show up in the chat when it shares them, for you to open or download. It can share a file of up to 10 MB at a time.
- **What it keeps:** the files in its home folder and in `/workspace` stay from one chat to the next. Programs it installs for the whole computer (`sudo apt-get`) are gone after the computer stops, for example when the machine restarts, and the agent has to install them again.
- **Separate computers:** agents do not share files. To give one agent's file to another, download it and send it to the other agent, or use **Share file…** on the file in the chat.

## Working in several threads

The main chat and all [threads](threads.md) with the same agent share its files. Continuing from an earlier message keeps the current files. It won’t restore older versions. For two versions of a report, ask the agent to save each draft under a different name.

## Rules for a folder

Ask the agent to save rules for a folder on its computer. For example, “Create an `AGENTS.md` file in the Invoices folder. Tell anyone working there to keep the original invoices and save corrections separately.”

When you ask the agent to work in a folder, it checks for rules along the path to each file.

- It starts in the folder you named. If the file is in a Git repository, it starts at the top of the nearest repository instead.
- In each folder, it reads `AGENTS.md` or, if that’s missing, `CLAUDE.md`. A subfolder’s rules take priority there.
- Reading a file just for reference doesn’t make that folder’s rules apply.
- When reviewing proposed changes in a Git repository, the agent uses the rules in place before those changes. It reviews proposed rules without following them unless you ask it to test them.

## What it can reach

- **The internet:** yes. The agent opens public web pages from its computer. Its web searches go another way: the agent host sends them to Exa, a search service in the United States.
- **Your network and the agent host machine:** no. The computer cannot reach other devices at home or in the office, such as a printer or a file share, nor the machine the agent host runs on.
- **Other agents:** no. Agents cannot reach each other's computers.

## Its limits

Each computer has 4 GB of memory and 2 processors. If a program the agent runs needs more memory than that, the computer stops; the files in its home folder and `/workspace` stay, and it starts again the next time the agent needs it.

Deleting an agent deletes its computer and every file on it.

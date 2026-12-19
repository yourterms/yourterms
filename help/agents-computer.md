# An agent's computer

Each agent has a computer of its own on the agent host: a sealed-off Linux machine where it does its work. There it runs commands, installs the programs it needs, reads and writes files, and opens web pages, without asking you each time, because that is the work you give it. Nothing it does there reaches your PC or the agent host machine itself.

## Files

- **Files you send** with a message are copied onto the agent's computer, so the agent can open them. Nothing else on your PC is shared with it. A file you send can be up to 10 MB.
- **Files the agent makes** show up in the chat when it shares them, for you to open or download. It can share a file of up to 10 MB at a time.
- **What it keeps:** the files in its home folder and in `/workspace` stay from one chat to the next. Programs it installs for the whole computer (`sudo apt-get`) are gone after the computer stops, for example when the machine restarts, and the agent has to install them again.
- **Separate computers:** agents do not share files. To give one agent's file to another, download it and send it to the other agent, or use **Share file…** on the file in the chat.

## What it can reach

- **The internet:** yes. The agent opens public web pages from its computer. Its web searches go another way: the agent host sends them to Exa, a search service in the United States.
- **Your network and the agent host machine:** no. The computer cannot reach other devices at home or in the office, such as a printer or a file share, nor the machine the agent host runs on.
- **Other agents:** no. Agents cannot reach each other's computers.

## Its limits

Each computer has 4 GB of memory and 2 processors. If a program the agent runs needs more memory than that, the computer stops; the files in its home folder and `/workspace` stay, and it starts again the next time the agent needs it.

Deleting an agent deletes its computer and every file on it.

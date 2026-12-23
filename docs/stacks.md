# Stacks

After this page you will have a stack of containers running from a Compose file, with its
files, logs and controls in one place.

## What a stack is

A stack is a folder that holds a Compose file and, optionally, an `.env` file. The Compose
file lists the services in the stack: which image each one uses, which ports it opens and
where it keeps its data. Sett keeps its own stacks under `/opt/sett/stacks/<name>/`.

Containers created outside Sett appear as stacks too. They are marked **Imported** and are
read-only until an administrator adopts them.

## Add a stack

Open **Stacks** and choose **New stack**, or use **+ Add** in the top bar.

1. Pick a starting point: an app from the catalogue, or an empty file you paste into or write yourself. The catalogue groups common homelab apps by what they do (media, files, home, network, language models and so on); the search box finds one by name. **Browse catalogue** opens them as cards: open one to read what the app does, its ports and folders, what it needs first, and whether Sett already covers that job.
2. Check or change the stack name. Use lowercase letters, numbers, dashes or underscores.
3. Check the Compose file and, if the stack needs one, its `.env` values.
4. Leave **Start it as soon as it is saved** ticked if you want it to run now.
5. Choose **Save stack**.

Sett checks the Compose file with Docker Compose before keeping it. If the file is not
valid, the stack is refused and no folder is left behind. The page shows the start progress
and the output Docker prints.

A stack name can only be used once. If another container already publishes one of the ports
in the file, Sett names the app that holds the port before saving anything.

## Start, stop and update

Open a stack to reach its controls:

| Button          | What happens                                                                     |
| --------------- | -------------------------------------------------------------------------------- |
| **Start**       | Runs the stack's services.                                                       |
| **Stop**        | Stops the services after asking you to confirm. Files and data stay.             |
| **Restart**     | Restarts the services without changing their files.                              |
| **Pull images** | Downloads the newest copy of each image; running services are not touched.       |
| **Update**      | Downloads the newest images and recreates the services. Files and data are kept. |

Every action that changes something runs as a job. The page shows the phases, the log and a
plain error sentence if Docker refuses. A stack runs one job at a time; a second request waits
until the current one finishes.

## Edit the files

The **Files** tab has two editors:

- **compose.yaml** — the services, images, ports and volumes. YAML syntax mistakes are marked
  in the gutter while you type.
- **.env** — optional `KEY=value` lines for values the Compose file refers to. After saving,
  every value is shown as dots.

Choose **Save changes** to check and save, or **Save and deploy** to save and start the stack.
Sett checks the new files with Docker Compose before replacing the old ones, so a mistake
leaves the working files in place. Comments and settings Sett does not recognise are kept.

An update that sends back a dotted value keeps the stored secret for that key. To change a
value, replace the dots with the new value.

## Stacks from outside Sett

A stack whose folder is outside `/opt/sett/stacks` is shown as **Imported** and **Read
only**. Sett can still show it, read its logs and run its actions, but it will not change
the files in that folder. An administrator can choose **Adopt** to record the folder as
managed and make the editor available. Adoption moves and copies nothing.

## Logs in a stack

The **Logs** tab merges the recent output of every service and prefixes each line with the
service name. It refreshes while a service is running. Open a service from the **Overview**
tab to read its own logs and control it as a single app.

## Delete a stack

An administrator can delete a stack. Sett stops its services first. Named volumes are
never deleted, and bind-mounted data folders stay where they are - unless the stack was
made by Sett and you tick **Erase the whole stack folder**, which removes everything under
it, data included, with no way back.

Tick **Also delete the compose and env files Sett manages** if those files should be removed
too. The stack folder is removed only when it is empty afterwards; any other file or data
folder keeps it in place.

## Who can do what

- **Viewers** see stacks, their services, files and logs.
- **Operators** can add stacks, edit their files and run their actions.
- **Administrators** can also adopt imported stacks, delete stacks and open an app shell.

Every action is recorded with the account that took it.

## If it didn't work

**"The compose file is not valid. Check the indentation, images and ports, then try again."**
The file passed to Docker Compose was refused. Check the indentation, that every service has
a valid image, and that every port line uses quotes around `HOST:CONTAINER`.

**"Port 8080 is already used by myapp (app). Pick another port or stop that app first."**
Another app or program holds that port on this machine. Change the host port in the Compose
file, or stop the app named in the message.

**"That stack is already doing something. Wait a moment."** A job is still running for this
stack. Wait for the progress card to finish, then try again.

**"Docker is not answering on this machine."** Docker is stopped or its socket is missing.
See [Troubleshooting](troubleshooting.md) for what to check first.

**"Adopt this stack before editing it."** The stack lives outside Sett's folder. Ask an
administrator to choose **Adopt** on its page before editing the files.

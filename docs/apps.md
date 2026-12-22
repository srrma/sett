# Apps

After this page you will know what the Apps list shows and what each button does.

**Apps** lists the containers running on a machine Hearth manages. Hearth does not create
containers here yet; it shows what is already on the machine and lets you control it.

## What the list shows

Each row is one container: its status, name, image, current CPU and memory use, and the
addresses it listens on. Containers that belong to a Compose project are grouped under that
project's name.

The list refreshes by itself every few seconds, so an app that crashes shows up without you
reloading the page.

## Reading the status

| What you see        | What it means                                                             |
| ------------------- | ------------------------------------------------------------------------- |
| **Running**         | The container is up and its own health check, if it has one, is passing.  |
| **Needs attention** | The container is up, but its health check is failing.                     |
| **Starting**        | The container started recently and its health check has not answered yet. |
| **Restarting**      | The container keeps exiting and restarting. Something is wrong.           |
| **Paused**          | The container is frozen. It keeps its memory but does nothing.            |
| **Stopped**         | The container exited, and it exited cleanly.                              |
| **Crashed**         | The container exited with an error. The row shows the exit code.          |

A container that Hearth cannot reach is shown as **Not known yet**, never as stopped.

## Working with an app

Choose an app to open it. From there you can:

- **Start**, **Stop**, **Restart**, **Pause** and **Unpause** it.
- Read its recent output on the **Logs** tab, which keeps following new lines.
- Open **Console** (administrators) for a shell inside the container. If the connection drops,
  the pane says so and offers **Reconnect**. The command row below the pane works on a phone.
- See where it keeps its files, the memory limit it was given, and the settings it was
  started with. Values whose names suggest a secret are replaced with dots.

Stopping gives the app a few seconds to shut down cleanly before it is forced. Removing an app
only removes the container: its volumes, folders and Compose files stay on the machine.

An app that belongs to a Compose project is controlled here but removed with its project, so
the list cannot delete half of a stack behind your back. Its page links to the stack, where
you can edit the files, read combined logs and start or stop the whole group. See
[Stacks](stacks.md).

## Who can do what

Viewers see apps, their logs and their settings. Operators can also start and stop them.
Only an administrator can remove an app, and every action is recorded with the account that
took it.

## When Docker is not running

If Docker stops answering, the list keeps showing the last known state and new actions fail
with **Docker is not answering on this machine.** See
[Troubleshooting](troubleshooting.md) for what to check first.

## If it didn't work

**"Docker is not answering on this machine."** Docker is stopped or its socket is missing. Start it and reload the page.

**An app will not start.** Open its **Logs** tab: the last lines usually name the cause. A port that another app holds is named in the message.

**A container shows "Crashed".** The exit code is beside it. Exit 137 means it ran out of memory; 1 usually means its own configuration is wrong. The stack page holds its settings.

More messages are in [Troubleshooting](troubleshooting.md).

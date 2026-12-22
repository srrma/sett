# Settings

After this page you will know what the Settings page changes and how to send a test notification.

**Settings** holds the choices that are about Hearth itself rather than one machine.

## Advanced details

**Show advanced details** changes what you see, never what you can do:

- Compose and `.env` editors, image names and digests, container ids and exit codes, the
  in-app shell, and console mode badges appear.
- With it off, the same pages keep their plain controls: start, stop, restart, logs, the
  game console, settings forms and the file browser.

Your role still decides what you can do. A viewer does not gain the shell by turning this on.

## Notification channels

Hearth tells you when a monitor changes or an alert fires. Add a channel for each place you
want the message:

| Kind                     | What you need                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| **ntfy**                 | The topic URL, for example `https://ntfy.sh/my-hearth-topic`                                 |
| **Discord** or **Slack** | The webhook URL from that service                                                            |
| **Webhook**              | A URL that accepts a JSON POST                                                               |
| **Email (SMTP)**         | Mail server, port, from address, to address, and a user and password if the server needs one |
| **Apprise**              | The URL of your own Apprise endpoint                                                         |

Addresses, passwords and tokens are stored encrypted. After saving, they show as dots:
leave the dots to keep the value, or type over them to change it.

Use the paper-plane icon on a channel to send a test message. A failure is retried twice and
then shown with what the service answered.

## Who can do what

Only an administrator can add, change, test or remove a notification channel. Everyone can
see monitors and alerts.

## If it didn't work

**"The service answered 404" on a test.** The webhook or topic address is wrong. Copy it
again from the service you are sending to.

**The test works but nothing arrives when a monitor goes down.** Check that the channel is
switched on, and that the monitor's check is enabled. A status that was already down does
not send again; it sends once when it changes.

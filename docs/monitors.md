# Monitors, alerts and notifications

After this page you will have checks running, alert rules that fire once, and messages arriving where you want them.

Hearth can watch things for you and tell you when they change: a web page that stops
answering, a machine that runs hot, a server that goes away.

## Checks

Open **Monitors** and choose **Add monitor**. A check has a name, a kind and a target:

| Kind         | What it checks                                | Target looks like     |
| ------------ | --------------------------------------------- | --------------------- |
| **Web page** | An address answers with a page (not an error) | `https://example.lan` |
| **Port**     | Something accepts a connection                | `192.168.1.20:8080`   |
| **Ping**     | A machine answers                             | `192.168.1.20`        |
| **App**      | A container on this machine is running        | pick an app           |

Each check runs every minute by default and gives up after five seconds. A check shows
**Up**, **Down** or **Not checked yet**, and keeps a month of history: open a check's menu
and choose **History** for its latency chart and recent results.

Hearth does not flip a check's answer on one bad result. Two failures in a row make it
**Down**, and two good answers bring it back **Up**. A single dropped packet is not an outage.

## Alert rules

An alert rule watches one number from every machine: CPU, memory, swap, the fullest disk,
temperature, or whether the machine is offline. A rule has a limit, a delay and a level
(info, warning or critical).

The rule fires once, after the condition has held for the whole delay, and sends one
message. When the condition clears it sends one "back to normal" message, not a stream of
them. The state is saved, so restarting Hearth does not send the same alert again.

The default rules are the ones in the manual: CPU above 90% for five minutes, memory above
92% for five minutes, the fullest disk above 90% for ten minutes, temperature above 85 °C
for two minutes, and a machine offline for 90 seconds. Edit or delete them like any other.

## Notification channels

Open **Settings** and choose **Add channel**:

- **ntfy** - a topic URL, for phone notifications.
- **Discord** or **Slack** - a webhook URL.
- **Webhook** - Hearth posts the message as JSON to your URL.
- **Email (SMTP)** - a mail server, a from address and a to address.
- **Apprise** - the URL of your own Apprise endpoint, if you run one.

Addresses, passwords and tokens are stored encrypted and are shown as dots afterwards.
Leave a dotted field alone to keep it, or type over it to change it.

Choose the paper-plane icon on a channel to send a test message. A failed send is retried
twice and then reported; no message is silently lost.

## Who can do what

Everyone signed in can see checks, alerts and rules. Operators add and edit checks.
Administrators manage alert rules and notification channels.

## If it didn't work

**"The connection was refused" on a web check.** The service is down or the address is
wrong. Open the address in a browser from the same machine as Hearth.

**A check stays "Not checked yet".** The first result appears within one interval. If it
never does, the target may be blocking the machine Hearth runs on.

**No notification arrives.** Open Settings and send a test message. A red result names what
the service answered; a green one means Hearth sent it and your phone or chat is the place
to look next.

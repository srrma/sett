# Updates

After this page you will know when an app has a newer image, how to apply it, and how to go back.

## Checking

Hearth checks every six hours, and when you choose **Check now** on a stack. It asks the registry for each image's digest; nothing is downloaded. A stack or app with a newer image gets an **Update** badge, and Home shows how many there are.

An image pinned to an exact digest is reported as **Pinned** and is not checked - it cannot move by design.

## Applying

- **A stack:** open it and choose **Update**. Hearth downloads the newest images and recreates the services. Files and data are kept.
- **One app in a stack:** open the app and choose **Get the newest version**. Only its service is pulled and recreated.
- An app that was not started from a Compose file has no update button; update it with the tool that made it.

Before a stack update, Hearth remembers what each service was running. For 24 hours the stack page offers **Go back to the previous version**, which points the tag at the old image and starts it again.

## What Hearth never does

It never updates anything by itself. Watching is automatic; changing is your decision. That is why the Watchtower catalogue entry carries a warning.

## If it didn't work

**"The registry wants a sign-in Hearth does not have."** A private registry needs credentials Hearth does not hold; pull the image yourself with Docker.

**The update fails and the app is still running.** Compose leaves the old container in place on a failed recreate. Read the job log for the daemon's sentence.

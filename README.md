# CloudySave

CloudySave is a self-hosted web app for storing files on a Linux server. It includes first-run administrator setup, account and role management, per-user storage quotas, and a responsive liquid-glass interface.

## Install

Clone or download this repository onto a Linux server with Node.js 22.5 or later, then run:

```sh
sudo bash ./install.sh
```

The installer creates a dedicated `cloudysave` system account, installs the app under `/opt/cloudysave`, and stores its database and files under `/var/lib/cloudysave`. On systemd-based systems it enables the `cloudysave` service; otherwise it installs a `cloudysave` launcher. The app listens on `127.0.0.1:8080`; put it behind an HTTPS reverse proxy (such as Caddy or nginx) before exposing it to the internet. This protects passwords, sessions, and uploaded files in transit.

Open the server through your HTTPS proxy to create the first administrator. The initial setup page is available only while no administrator exists. Administrators can create accounts, assign the `user` or `admin` role, set a quota of at least 1 GiB, or choose **Use remaining space**. That option is an uncapped quota, not reserved capacity: uploads still stop when the server's data filesystem runs out of space.

Useful service commands:

```sh
sudo systemctl start cloudysave
sudo systemctl status cloudysave
sudo journalctl -u cloudysave -f
```

On systems without systemd, start the service with `sudo -u cloudysave cloudysave`. Using `bash` to run the installer also works when the source directory is mounted `noexec` or the downloaded script lacks its executable bit.

## Uninstall

Run `sudo bash ./uninstall.sh` to remove CloudySave and permanently delete its accounts, database, and stored files. The script asks you to type `PURGE` before deleting data. To remove the app but preserve its data and service account for a later reinstall, run `sudo bash ./uninstall.sh --keep-data`.

## Development

```sh
npm install
npm start
```

The development server binds to localhost by default. For local testing, visit `http://127.0.0.1:8080`.

Run the focused tests with:

```sh
npm test
```

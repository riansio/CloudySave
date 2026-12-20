# CloudySave

CloudySave is a self-hosted web app for storing files on a Linux server. It includes first-run administrator setup, account and role management, per-user storage quotas, and a responsive liquid-glass interface.

## Install

On a Linux server with Node.js 22.5 or later, install CloudySave directly from GitHub:

```sh
curl -fsSL https://raw.githubusercontent.com/riansio/CloudySave/main/install.sh | sudo bash
```

The installer downloads the complete app source from GitHub, creates a dedicated `cloudysave` system account, installs the app under `/opt/cloudysave`, and stores its database and files under `/var/lib/cloudysave`. On systemd-based systems it enables the `cloudysave` service; otherwise it installs a `cloudysave` launcher. The app listens on `127.0.0.1:8080`; put it behind an HTTPS reverse proxy (such as Caddy or nginx) before exposing it to the internet. This protects passwords, sessions, and uploaded files in transit.

If you are already logged in as root and your system does not have `sudo`, run the root-only installer instead:

```sh
curl -fsSL https://raw.githubusercontent.com/riansio/CloudySave/main/install-root.sh | bash
```

The root-only installer downloads and runs the same GitHub installer; no local clone or repository files are required.

To install a specific branch or tag, set `CLOUDYSAVE_REF` for the installer, for example:

```sh
curl -fsSL https://raw.githubusercontent.com/riansio/CloudySave/main/install.sh | sudo env CLOUDYSAVE_REF=refs/heads/main bash
```

Open the server through your HTTPS proxy to create the first administrator. The initial setup page is available only while no administrator exists. Administrators can create accounts, assign the `user` or `admin` role, set a quota of at least 1 GiB, or choose **Use remaining space**. That option is an uncapped quota, not reserved capacity: uploads still stop when the server's data filesystem runs out of space.

Useful service commands:

```sh
sudo systemctl start cloudysave
sudo systemctl status cloudysave
sudo journalctl -u cloudysave -f
```

On systems without systemd, start the service with `sudo -u cloudysave cloudysave`.

## Uninstall

The installer adds a `cloudysave-uninstall` command. Run `sudo cloudysave-uninstall` to remove CloudySave and permanently delete its accounts, database, and stored files. The script asks you to type `PURGE` before deleting data. To remove the app but preserve its data and service account for a later reinstall, run `sudo cloudysave-uninstall --keep-data`.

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
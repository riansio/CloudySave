# CloudySave

CloudySave is a self-hosted web app for storing files on a Linux server. It includes first-run administrator setup, account and role management, per-user storage quotas, and a responsive liquid-glass interface.

## Install

Clone or download this repository onto a Linux server with Python 3, then run:

```sh
sudo ./install.sh
```

The installer creates a dedicated `cloudysave` system account, installs the app under `/opt/cloudysave`, and stores its database and files under `/var/lib/cloudysave`. On systemd-based systems it enables the `cloudysave` service; otherwise it installs a `cloudysave` launcher. The app listens on `127.0.0.1:8080`; put it behind an HTTPS reverse proxy (such as Caddy or nginx) before exposing it to the internet. This protects passwords, sessions, and uploaded files in transit.

Open the server through your HTTPS proxy to create the first administrator. The initial setup page is available only while no administrator exists. Administrators can create accounts, assign the `user` or `admin` role, set a quota of at least 1 GiB, or choose **Use remaining space**. That option is an uncapped quota, not reserved capacity: uploads still stop when the server's data filesystem runs out of space.

Useful service commands:

```sh
sudo systemctl status cloudysave
sudo journalctl -u cloudysave -f
```

On systems without systemd, start the service with `sudo -u cloudysave cloudysave`.

## Development

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
CLOUDYSAVE_DATA_DIR=./data .venv/bin/flask --app app run
```

The development server binds to localhost by default. For local testing, visit `http://127.0.0.1:5000`. The app creates a persistent random session key in its data directory if `CLOUDYSAVE_SECRET_KEY` is not set.

Run the focused tests with:

```sh
python3 -m unittest discover -s tests
```

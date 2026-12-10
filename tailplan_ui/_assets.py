"""Find the static UI assets (CSS, JSON, licenses). The Effect port in `packages/ui` owns them."""
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _find() -> Path:
    # An installed wheel or a copied share folder holds the files in `assets`. A checkout links
    # `assets` to `packages/ui/assets`. An npm package has no link, so it reads the folder directly.
    for candidate in (_HERE / "assets", _HERE.parent / "packages" / "ui" / "assets"):
        if (candidate / "registry.json").is_file():
            return candidate
    raise FileNotFoundError("tailplan_ui assets are missing; reinstall the client")


ASSETS = _find()

"""One time model setup: faster-whisper model + Argos en->hi package."""

from argostranslate import package as argos_package
from faster_whisper import WhisperModel

MODEL_SIZE = "base.en"


def setup_argos():
    installed = argos_package.get_installed_packages()
    if any(p.from_code == "en" and p.to_code == "hi" for p in installed):
        print("Argos English->Hindi package already installed.")
        return
    print("Updating Argos package index (needs internet)...")
    argos_package.update_package_index()
    available = argos_package.get_available_packages()
    match = next((p for p in available if p.from_code == "en" and p.to_code == "hi"), None)
    if match is None:
        raise RuntimeError("English->Hindi package not found in Argos index.")
    print("Downloading Argos English->Hindi package...")
    argos_package.install_from_path(match.download())
    print("Argos English->Hindi package installed.")


def setup_whisper():
    print(f"Downloading faster-whisper '{MODEL_SIZE}' model (INT8 CPU, needs internet)...")
    WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")
    print("Whisper model ready.")


if __name__ == "__main__":
    setup_whisper()
    setup_argos()
    print("\nAll models are ready. Start the backend with run.bat")

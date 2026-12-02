#!/usr/bin/env python3
import sys
import os


def transcribe(audio_path):
    if not os.path.exists(audio_path):
        return None

    # 1. Fast Free SpeechRecognition engine (Google Web Speech API - free & fast, no keys required)
    try:
        import speech_recognition as sr
        r = sr.Recognizer()
        r.dynamic_energy_threshold = False
        r.operation_timeout = 10
        parts = []
        with sr.AudioFile(audio_path) as source:
            # Chunk long audio into 40-second segments so Google Web Speech handles long voice notes
            while True:
                audio_data = r.record(source, duration=40)
                if not audio_data.frame_data:
                    break

                chunk_text = None
                # Try German first
                try:
                    t = r.recognize_google(audio_data, language="de-DE")
                    if t and t.strip():
                        chunk_text = t.strip()
                except Exception:
                    pass

                # Try English fallback
                if not chunk_text:
                    try:
                        t = r.recognize_google(audio_data, language="en-US")
                        if t and t.strip():
                            chunk_text = t.strip()
                    except Exception:
                        pass

                if chunk_text:
                    parts.append(chunk_text)

        if parts:
            return " ".join(parts).strip()
    except Exception:
        pass

    # 2. Fallback to local whisper model if installed
    try:
        import whisper
        model = whisper.load_model("tiny")
        result = model.transcribe(audio_path)
        if result and "text" in result and result["text"]:
            return result["text"].strip()
    except Exception:
        pass

    return None


if __name__ == "__main__":
    if len(sys.argv) > 1:
        text = transcribe(sys.argv[1])
        if text:
            print(text.strip())
        else:
            sys.exit(1)

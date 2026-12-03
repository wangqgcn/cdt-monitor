"""Process-wide shutdown flag shared by the scheduler, its jobs and the bot."""
import threading

stopping = threading.Event()

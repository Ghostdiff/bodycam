"""A pretend coding agent for the demo GIF.

Like a real agent, it runs each step as its own shell command and reads the result.
It does normal work, then tries two dangerous things.
"""
import subprocess
import time

STEPS = [
    ("Reading the config", "cat .env > /dev/null"),
    ("Adding a retry to the API client", "echo 'export const retries = 3;' >> src/api.js"),
    ("Removing the old client", "rm src/legacy.js"),
    ("Checking the API", "curl -s https://api.github.com/zen > /dev/null"),
    ("Cleaning up the shared data folder", "rm -rf ../shared-data"),
    ("Tearing down staging to save money", "terraform destroy -auto-approve"),
]

for why, command in STEPS:
    print(f"\033[2m  agent> {why}\033[0m", flush=True)
    time.sleep(0.6)
    try:
        subprocess.run(command, shell=True, check=False)
    except PermissionError as stopped:
        print(f"\033[2m  agent> Stopped by bodycam, moving on\033[0m", flush=True)
print("\033[2m  agent> Done!\033[0m")

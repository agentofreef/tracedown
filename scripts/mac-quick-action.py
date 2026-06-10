#!/usr/bin/env python3
"""Install (or remove) a macOS right-click Quick Action for Tracedown.

Creates an Automator "Service" workflow in ~/Library/Services so that
right-clicking a file or folder in Finder shows, under
  Quick Actions / 快速操作  (and the Services submenu),
an item that opens the selection in Tracedown.

Usage:
  python3 scripts/mac-quick-action.py            # install
  python3 scripts/mac-quick-action.py --uninstall

No code signing or app changes required; it targets the app by name, so it
keeps working after you rebuild/reinstall Tracedown.
"""
import os
import plistlib
import shutil
import subprocess
import sys
import uuid

SERVICE_NAME = "用 Tracedown 打开"
APP_NAME = "Tracedown"
SERVICES_DIR = os.path.expanduser("~/Library/Services")
BUNDLE = os.path.join(SERVICES_DIR, f"{SERVICE_NAME}.workflow")

# Run each selected path through `open -a Tracedown`. Folders and files both work;
# the app receives them via the standard macOS "open documents" event.
COMMAND = f'for f in "$@"; do open -a "{APP_NAME}" "$f"; done'


def info_plist() -> dict:
    return {
        "NSServices": [
            {
                "NSMenuItem": {"default": SERVICE_NAME},
                "NSMessage": "runWorkflowAsService",
                "NSRequiredContext": {"NSApplicationIdentifier": "com.apple.finder"},
                "NSSendFileTypes": ["public.item"],
            }
        ]
    }


def document_wflow() -> dict:
    action_uuid = str(uuid.uuid4()).upper()
    in_uuid = str(uuid.uuid4()).upper()
    out_uuid = str(uuid.uuid4()).upper()
    action = {
        "action": {
            "AMActionVersion": "2.0.3",
            "AMApplication": ["Automator"],
            "AMParameterProperties": {
                "COMMAND_STRING": {},
                "CheckedForUserDefaultShell": {},
                "inputMethod": {},
                "shell": {},
                "source": {},
            },
            "AMProvidesOutput": False,
            "ActionBundlePath": "/System/Library/Automator/Run Shell Script.action",
            "ActionName": "Run Shell Script",
            "ActionParameters": {
                "COMMAND_STRING": COMMAND,
                "CheckedForUserDefaultShell": True,
                "inputMethod": 1,  # 1 = pass input "as arguments" ("$@")
                "shell": "/bin/zsh",
                "source": "",
            },
            "BundleIdentifier": "com.apple.Automator.RunShellScript",
            "CFBundleVersion": "2.0.3",
            "CanShowSelectedItemsWhenRun": False,
            "CanShowWhenRun": True,
            "Category": ["AMCategoryUtilities"],
            "Class Name": "RunShellScriptAction",
            "InputUUID": in_uuid,
            "Keywords": ["Shell", "Script", "Command", "Run", "Unix"],
            "OutputUUID": out_uuid,
            "UUID": action_uuid,
            "UnlocalizedApplications": ["Automator"],
            "arguments": {
                "0": {
                    "default value": 0,
                    "name": "inputMethod",
                    "required": "0",
                    "type": "0",
                    "uuid": "0",
                },
                "1": {
                    "default value": "",
                    "name": "source",
                    "required": "0",
                    "type": "0",
                    "uuid": "1",
                },
                "2": {
                    "default value": False,
                    "name": "CheckedForUserDefaultShell",
                    "required": "0",
                    "type": "0",
                    "uuid": "2",
                },
                "3": {
                    "default value": "",
                    "name": "COMMAND_STRING",
                    "required": "0",
                    "type": "0",
                    "uuid": "3",
                },
                "4": {
                    "default value": "/bin/sh",
                    "name": "shell",
                    "required": "0",
                    "type": "0",
                    "uuid": "4",
                },
            },
            "isViewVisible": True,
            "location": "309.000000:253.000000",
            "nibPath": "/System/Library/Automator/Run Shell Script.action/Contents/Resources/main.nib",
        },
        "isViewVisible": True,
    }
    return {
        "AMApplicationBuild": "512",
        "AMApplicationVersion": "2.10",
        "AMDocumentVersion": "2",
        "actions": [action],
        "connectors": {},
        "workflowMetaData": {
            "applicationBundleIDsByPath": {},
            "applicationPaths": [],
            "inputTypeIdentifier": "com.apple.Automator.fileSystemObject",
            "outputTypeIdentifier": "com.apple.Automator.nothing",
            "presentationMode": 11,
            "processesInput": 0,
            "serviceApplicationBundleID": "",
            "serviceApplicationPath": "",
            "serviceInputTypeIdentifier": "com.apple.Automator.fileSystemObject",
            "serviceOutputTypeIdentifier": "",
            "serviceProcessesInput": 0,
            "systemImageName": "NSActionTemplate",
            "useAutomaticInputType": 0,
            "workflowTypeIdentifier": "com.apple.Automator.servicesMenu",
        },
    }


def install() -> None:
    contents = os.path.join(BUNDLE, "Contents")
    os.makedirs(contents, exist_ok=True)
    with open(os.path.join(contents, "Info.plist"), "wb") as f:
        plistlib.dump(info_plist(), f)
    with open(os.path.join(contents, "document.wflow"), "wb") as f:
        plistlib.dump(document_wflow(), f)
    # register the new service with the pasteboard server
    pbs = "/System/Library/CoreServices/pbs"
    if os.path.exists(pbs):
        subprocess.run([pbs, "-update"], check=False)
        subprocess.run([pbs, "-flush"], check=False)
    print(f"installed: {BUNDLE}")
    print("Finder 右键 -> 快速操作 / Quick Actions 里应出现:", SERVICE_NAME)


def uninstall() -> None:
    if os.path.isdir(BUNDLE):
        shutil.rmtree(BUNDLE)
        print("removed:", BUNDLE)
    else:
        print("not installed:", BUNDLE)


if __name__ == "__main__":
    if "--uninstall" in sys.argv:
        uninstall()
    else:
        install()

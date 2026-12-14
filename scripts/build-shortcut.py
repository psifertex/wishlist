#!/usr/bin/env python3
"""
Builds the iOS "Add To Wishlist" shortcut and signs it (macOS only).

    python3 scripts/build-shortcut.py https://gifts.example.com out/AddToWishlist.shortcut

What the shortcut does, from the share sheet:
  - Safari web page: downloads <origin>/shortcut.js, runs it on the page, and
    opens the add-page address it returns. The result goes through the URL
    action first: handing the script's text straight to Open URLs drops
    everything after "d=".
  - Anything else (a link or text shared from another app): opens
    <origin>/add?share=<the shared text>, which fills in the link and name.
  - Run on its own, with nothing shared: uses the clipboard the same way. The
    Amazon app's Share button only offers "Copy link", so: copy, then run.

Signing uses `shortcuts sign --mode anyone`, so anyone can import the file.
"""
import os
import plistlib
import subprocess
import sys
import tempfile
import uuid

GIFT_GLYPH = 59744  # wrapped present
GREEN = 431817727  # 0x19BD03FF; some tables label this value "teal"


def new_id() -> str:
    return str(uuid.uuid4()).upper()


def output(uid: str, name: str) -> dict:
    return {"OutputName": name, "OutputUUID": uid, "Type": "ActionOutput"}


def attachment(ref: dict) -> dict:
    return {"Value": ref, "WFSerializationType": "WFTextTokenAttachment"}


def text(prefix: str = "", ref: dict | None = None) -> dict:
    """A text field: literal prefix, optionally followed by one variable."""
    if ref is None:
        return {"Value": {"string": prefix, "attachmentsByRange": {}}, "WFSerializationType": "WFTextTokenString"}
    return {
        "Value": {"string": prefix + "￼", "attachmentsByRange": {f"{{{len(prefix)}, 1}}": ref}},
        "WFSerializationType": "WFTextTokenString",
    }


def action(identifier: str, **params) -> dict:
    return {"WFWorkflowActionIdentifier": f"is.workflow.actions.{identifier}", "WFWorkflowActionParameters": params}


def build(origin: str) -> dict:
    shared = {"Type": "ExtensionInput"}
    group = new_id()
    kind, script, result, url = new_id(), new_id(), new_id(), new_id()
    encoded, share_url = new_id(), new_id()
    actions = [
        action("getitemtype", UUID=kind, WFInput=attachment(shared)),
        # If the shared item is a Safari web page…
        action(
            "conditional",
            GroupingIdentifier=group,
            WFControlFlowMode=0,
            WFCondition=99,  # contains
            WFConditionalActionString="Safari",
            WFInput={"Type": "Variable", "Variable": attachment(output(kind, "Type"))},
        ),
        action("downloadurl", UUID=script, WFURL=f"{origin}/shortcut.js", WFHTTPMethod="GET"),
        action("runjavascriptonwebpage", UUID=result, WFInput=attachment(shared), WFJavaScript=text("", output(script, "Contents of URL"))),
        action("url", UUID=url, WFURLActionURL=text("", output(result, "JavaScript Result"))),
        action("openurl", WFInput=attachment(output(url, "URL"))),
        # …otherwise it's a link or text from another app.
        action("conditional", GroupingIdentifier=group, WFControlFlowMode=1),
        # URL Encode's input is a text field: it must be a text template. A bare
        # variable link (WFTextTokenAttachment) arrives empty.
        action("urlencode", UUID=encoded, WFInput=text("", shared)),
        action("url", UUID=share_url, WFURLActionURL=text(f"{origin}/add?share=", output(encoded, "URL Encoded Text"))),
        action("openurl", WFInput=attachment(output(share_url, "URL"))),
        action("conditional", GroupingIdentifier=group, WFControlFlowMode=2),
    ]
    return {
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "2607.0.2",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": GREEN, "WFWorkflowIconGlyphNumber": GIFT_GLYPH},
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": ["WFSafariWebPageContentItem", "WFURLContentItem", "WFStringContentItem"],
        # Run on its own (not from a share): use the copied link, e.g. from the Amazon app's "Copy link".
        "WFWorkflowNoInputBehavior": {"Name": "WFWorkflowNoInputBehaviorGetClipboard", "Parameters": {}},
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["ActionExtension"],
        "WFQuickActionSurfaces": [],
    }


def main() -> None:
    if len(sys.argv) != 3 or not sys.argv[1].startswith("https://"):
        sys.exit("usage: build-shortcut.py https://<your site> <output.shortcut>")
    origin, out = sys.argv[1].rstrip("/"), sys.argv[2]
    with tempfile.TemporaryDirectory() as tmp:
        unsigned = os.path.join(tmp, "unsigned.shortcut")
        with open(unsigned, "wb") as f:
            plistlib.dump(build(origin), f, fmt=plistlib.FMT_BINARY)
        if os.path.exists(out):
            os.remove(out)
        subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", unsigned, "--output", out], check=True)
    print(f"signed: {out}")


if __name__ == "__main__":
    main()

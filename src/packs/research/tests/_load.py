"""Load a tool from a pack skill folder (the folder names have hyphens)."""

import importlib.util
import os
import sys

# the pack tree is shipped data - never write bytecode caches into it
sys.dont_write_bytecode = True

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load(skill, name):
    path = os.path.join(ROOT, "skills", skill, name + ".py")
    spec = importlib.util.spec_from_file_location("research_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

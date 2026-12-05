"""Run the real ``hermes`` CLI (``hermes_cli.main.main``) for the e2e test, minus one launch step.

``hermes_bootstrap`` treats a throwaway HERMES_HOME as a "borrowing" data root and, in
``venv_sync.prepare_launch``, tries to sync a dependency environment of its own for it (a full
``uv`` build: minutes, and it needs a C++ toolchain). The test interpreter already runs on the
install's managed environment (``bin/test``), so only that step is replaced with "nothing to do";
the rest of the bootstrap and everything after it (argparse, plugin discovery,
``cmd_dashboard``/``start_server``, plugin CLI commands) is the shipped code.
"""
import sys

if __name__ == "__main__":
    import hermes_cli.venv_sync as venv_sync

    venv_sync.prepare_launch = lambda project_root, argv: None
    from hermes_cli.main import main

    sys.argv = ["hermes", *sys.argv[1:]]
    sys.exit(main())

"""Run the real ``hermes`` CLI (``hermes_cli.main.main``) for the e2e test, minus two launch steps.

``hermes_bootstrap`` treats a throwaway HERMES_HOME as a "borrowing" data root and starts work of
its own for it:

* ``venv_sync.prepare_launch`` — tries to sync a dependency environment for the home (a full
  ``uv`` build: minutes, and it needs a C++ toolchain). The test interpreter already runs on the
  install's managed environment (``bin/test``), so only that step is replaced with "nothing to do".
* ``default_plugins.spawn_install`` — the boot bootstrap's ``install_default_plugins`` step starts
  a DETACHED child (``start_new_session=True``) that installs the default plugin set into every
  home under this HERMES_HOME: another ``uv`` build, plus ``python-olm`` compiled from source with
  g++. It outlives the CLI that started it — it leads its own session, so the process group the
  fixtures stop cannot reach it, and it keeps writing into the run dir minutes after the test
  finished (t_d30e11e1, t_626c2d9f).

Neither step is under test here: the throwaway home gets the ``hq`` plugin copied in by the
fixture, and nothing in the suite reads the default catalog. So both are no-ops; the rest of the
bootstrap and everything after it (argparse, plugin discovery, ``cmd_dashboard``/``start_server``,
plugin CLI commands) is the shipped code.
"""
import sys

if __name__ == "__main__":
    import hermes_cli.default_plugins as default_plugins
    import hermes_cli.venv_sync as venv_sync

    venv_sync.prepare_launch = lambda project_root, argv: None
    # ``step_install_default_plugins`` looks this up on the module at call time, so the boot step
    # reports "nothing spawned" and the detached installer never starts.
    default_plugins.spawn_install = lambda home=None: False
    from hermes_cli.main import main

    sys.argv = ["hermes", *sys.argv[1:]]
    sys.exit(main())

"""Rules for the end-to-end test. Their outputs differ on every run, so equal outputs prove a cache hit."""

DEFAULT_NODE_PATH = "/usr/local/bin:/usr/bin:/bin"

def _generated_impl(ctx):
    out = ctx.actions.declare_output("out", dir = ctx.attrs.is_directory)
    node_path = read_root_config("e2e", "node_path", DEFAULT_NODE_PATH)
    args = ["dir", out.as_output()] if ctx.attrs.is_directory else ["file", out.as_output(), str(ctx.attrs.size_bytes)]
    ctx.actions.run(
        cmd_args("node", ctx.attrs.script, *args),
        env = {"PATH": node_path},
        category = "generate",
    )
    return [DefaultInfo(default_output = out)]

generated = rule(
    impl = _generated_impl,
    attrs = {
        "is_directory": attrs.bool(default = False),
        "script": attrs.source(default = "generate.mjs"),
        "size_bytes": attrs.int(default = 16),
    },
)

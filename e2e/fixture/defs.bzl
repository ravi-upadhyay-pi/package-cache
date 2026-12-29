"""Rules for the end-to-end test. Their outputs differ on every run, so equal outputs prove a cache hit."""

def _generated_impl(ctx):
    out = ctx.actions.declare_output("out", dir = ctx.attrs.is_directory)
    ctx.actions.run(
        ["sh", "-c", ctx.attrs.command, "--", out.as_output()],
        category = "generate",
    )
    return [DefaultInfo(default_output = out)]

generated = rule(
    impl = _generated_impl,
    attrs = {
        "command": attrs.string(),
        "is_directory": attrs.bool(default = False),
    },
)

def _cached_platform_impl(ctx):
    configuration = ConfigurationInfo(constraints = {}, values = {})
    platform = ExecutionPlatformInfo(
        label = ctx.label.raw_target(),
        configuration = configuration,
        executor_config = CommandExecutorConfig(
            local_enabled = True,
            remote_enabled = False,
            remote_cache_enabled = True,
            allow_cache_uploads = True,
            use_windows_path_separators = False,
        ),
    )
    return [
        DefaultInfo(),
        ExecutionPlatformRegistrationInfo(platforms = [platform]),
    ]

# Runs every action locally and reads and writes its outputs through the remote cache.
cached_platform = rule(
    impl = _cached_platform_impl,
    attrs = {},
)

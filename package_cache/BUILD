load("@rules_blood//rules:defs.bzl", "blood_binary", "blood_library", "blood_lint", "blood_lint_fix", "blood_test")

_SRCS = [
    "types.blood",
    "index.blood",
    "chunk_plan.blood",
    "action_outputs.blood",
    "engine.blood",
    "grpc_server.blood",
    "reapi_service.blood",
]

_GHA_STORE_CAPS = ["Clock", "Fs", "Net", "Process", "Random", "Scheduler"]
_LIB_CAPS = ["Clock", "Fs", "Net", "Process", "Random", "Scheduler", "Stdio"]
_CAPS = ["Clock", "Env", "Fs", "Net", "Process", "Random", "Scheduler", "Stdio"]

_HTTP_GRANTS = [
    'Grant { via: ["http", "schedule"], caps: [.Clock] }',
    'Grant { via: ["http", "tls"], caps: [.Fs] }',
    'Grant { via: ["http", "tls.io"], caps: [.Fs, .Net] }',
]

_GRANTS = [
    'Grant { via: ["grpc", "http"], caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }',
] + _HTTP_GRANTS

_DEPS = [
    ":gha_store",
    "//proto:schemas_blood_proto",
    "@rules_blood//pkgs:bsqlite",
    "@rules_blood//pkgs:grpc",
    "@rules_blood//pkgs:http",
    "@rules_blood//pkgs:proto",
]

_GHA_STORE_DEPS = ["@rules_blood//pkgs:http"]

# Only tests may use the verification library.
_TEST_DEPS = _DEPS + ["@rules_blood//pkgs:verify"]

blood_library(
    name = "gha_store",
    srcs = ["gha_store.blood"],
    caps = _GHA_STORE_CAPS,
    deps = _GHA_STORE_DEPS,
)

blood_lint(
    name = "gha_store_lint",
    package_name = "gha_store",
    srcs = ["gha_store.blood"],
    caps = _GHA_STORE_CAPS,
    grants = _HTTP_GRANTS,
    deps = _GHA_STORE_DEPS,
)

blood_test(
    name = "gha_store_test",
    package_name = "gha_store",
    srcs = [
        "gha_store.blood",
        "fake_gha_tests.blood",
        "gha_store_tests.blood",
    ],
    caps = _GHA_STORE_CAPS,
    grants = _HTTP_GRANTS,
    deps = _GHA_STORE_DEPS,
)

blood_library(
    name = "package_cache_lib",
    package_name = "package_cache",
    srcs = _SRCS,
    caps = _LIB_CAPS,
    deps = _DEPS,
)

blood_binary(
    name = "package_cache",
    srcs = _SRCS + ["main.blood"],
    caps = _CAPS,
    entry = "package_cache.main",
    grants = _GRANTS,
    out = "package-cache",
    release = True,
    deps = _DEPS,
    visibility = ["PUBLIC"],
)

blood_lint(
    name = "package_cache_lint",
    package_name = "package_cache",
    srcs = _SRCS + ["main.blood"],
    caps = _CAPS,
    dead = True,
    entries = ["package_cache.main"],
    grants = _GRANTS,
    deps = _DEPS,
)

blood_lint_fix(
    name = "package_cache_lint_fix",
    package_name = "package_cache",
    srcs = _SRCS + ["main.blood"],
    caps = _CAPS,
    grants = _GRANTS,
    deps = _DEPS,
)

[
    blood_test(
        name = "{}_test".format(name),
        package_name = "package_cache",
        srcs = _SRCS + [
            "main.blood",
            "fake_gha_tests.blood",
            "test_support_tests.blood",
            "{}_tests.blood".format(name),
        ],
        caps = _CAPS,
        grants = _GRANTS,
        deps = _TEST_DEPS,
    )
    for name in ["action_outputs", "chunk_plan", "compaction", "engine", "engine_remote", "grpc_server", "index", "main", "reapi_service", "types"]
]

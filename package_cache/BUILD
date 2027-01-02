load("@rules_blood//rules:defs.weld", blood)

const SRCS: Vec<str> = [
    "types.blood",
    "index.blood",
    "chunk_plan.blood",
    "action_outputs.blood",
    "engine.blood",
    "grpc_server.blood",
    "reapi_service.blood",
]

const GHA_STORE_CAPS: Vec<str> = ["Clock", "Fs", "Net", "Process", "Random", "Scheduler"]
const LIB_CAPS: Vec<str> = ["Clock", "Fs", "Net", "Process", "Random", "Scheduler", "Stdio"]
const CAPS: Vec<str> = ["Clock", "Env", "Fs", "Net", "Process", "Random", "Scheduler", "Stdio"]

const HTTP_GRANTS: Vec<str> = [
    "Grant { via: [\"http\", \"schedule\"], caps: [.Clock] }",
    "Grant { via: [\"http\", \"tls\"], caps: [.Fs] }",
    "Grant { via: [\"http\", \"tls.io\"], caps: [.Fs, .Net] }",
]

const GRANTS: Vec<str> = [
    "Grant { via: [\"grpc\", \"http\"], caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }",
] + HTTP_GRANTS

const DEPS: Vec<str> = [
    ":gha_store",
    "//proto:schemas_blood_proto",
    "@rules_blood//pkgs:bsqlite",
    "@rules_blood//pkgs:grpc",
    "@rules_blood//pkgs:http",
    "@rules_blood//pkgs:proto",
]

const GHA_STORE_DEPS: Vec<str> = ["@rules_blood//pkgs:http"]

// Only tests may use the verification library.
const TEST_DEPS: Vec<str> = DEPS + ["@rules_blood//pkgs:verify"]

blood.blood_library(
    name: "gha_store",
    srcs: ["gha_store.blood"],
    caps: GHA_STORE_CAPS,
    deps: GHA_STORE_DEPS,
)

blood.blood_lint(
    name: "gha_store_lint",
    package_name: "gha_store",
    srcs: ["gha_store.blood"],
    caps: GHA_STORE_CAPS,
    grants: HTTP_GRANTS,
    deps: GHA_STORE_DEPS,
)

blood.blood_test(
    name: "gha_store_test",
    package_name: "gha_store",
    srcs: [
        "gha_store.blood",
        "fake_gha_tests.blood",
        "gha_store_tests.blood",
    ],
    caps: GHA_STORE_CAPS,
    grants: HTTP_GRANTS,
    deps: GHA_STORE_DEPS,
)

blood.blood_library(
    name: "package_cache_lib",
    package_name: "package_cache",
    srcs: SRCS,
    caps: LIB_CAPS,
    deps: DEPS,
)

blood.blood_binary(
    name: "package_cache",
    srcs: SRCS + ["main.blood"],
    caps: CAPS,
    entry: "package_cache.main",
    grants: GRANTS,
    out: "package-cache",
    release: true,
    deps: DEPS,
    visibility: ["PUBLIC"],
)

blood.blood_lint(
    name: "package_cache_lint",
    package_name: "package_cache",
    srcs: SRCS + ["main.blood"],
    caps: CAPS,
    dead: true,
    entries: ["package_cache.main"],
    grants: GRANTS,
    deps: DEPS,
)

blood.blood_lint_fix(
    name: "package_cache_lint_fix",
    package_name: "package_cache",
    srcs: SRCS + ["main.blood"],
    caps: CAPS,
    grants: GRANTS,
    deps: DEPS,
)

for name in ["action_outputs", "chunk_plan", "compaction", "engine", "engine_remote", "grpc_server", "index", "main", "reapi_service", "types"] {
    blood.blood_test(
        name: "${name}_test",
        package_name: "package_cache",
        srcs: SRCS + [
            "main.blood",
            "fake_gha_tests.blood",
            "test_support_tests.blood",
            "${name}_tests.blood",
        ],
        caps: CAPS,
        grants: GRANTS,
        deps: TEST_DEPS,
    )
}

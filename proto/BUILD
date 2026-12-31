load("@rules_blood_proto//rules:defs.bzl", "blood_proto_library")
load("@rules_proto//rules:defs.bzl", "proto_library")

proto_library(
    name = "admin_proto",
    srcs = ["admin.proto"],
)

# One target for every schema, because two generated packages may not share an imported file.
proto_library(
    name = "schemas",
    deps = [
        ":admin_proto",
        "@third_party_proto//googleapis:bytestream",
        "@third_party_proto//remote_apis:remote_execution",
    ],
)

blood_proto_library(
    name = "schemas_blood_proto",
    proto = ":schemas",
    visibility = ["PUBLIC"],
)

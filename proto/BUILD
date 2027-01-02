load("@rules_blood_proto//rules:defs.weld", blood_proto)
load("@rules_proto//rules:defs.weld", proto)

proto.proto_library(
    name: "admin_proto",
    srcs: ["admin.proto"],
)

// One target for every schema, because two generated packages may not share an imported file.
proto.proto_library(
    name: "schemas",
    deps: [
        ":admin_proto",
        "@third_party_proto//googleapis:bytestream",
        "@third_party_proto//remote_apis:remote_execution",
    ],
)

blood_proto.blood_proto_library(
    name: "schemas_blood_proto",
    proto: ":schemas",
    visibility: ["PUBLIC"],
)

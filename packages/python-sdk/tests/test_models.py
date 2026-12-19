"""Round-trip Pydantic validation tests for SimulationResult and nested models."""

from stellar_footprint.models import (
    AuthEntry,
    AuthorizationInvocation,
    ContractInvocation,
    FootprintEntry,
    FootprintInput,
    SignerThresholdReport,
    SignerWeight,
    SimulationResult,
)


def test_simulation_result_full_backend_payload_round_trip():
    payload = {
        "success": True,
        "simulatedAt": "2026-12-19T10:00:00.000Z",
        "upgradedFromV0": True,
        "type": "invokeHostFunction",
        "feeBump": True,
        "cacheHit": False,
        "code": "OK",
        "diagnosticEvents": ["diag-1", "diag-2"],
        "rawFootprint": {
            "readOnly": ["AAAA"],
            "readWrite": ["BBBB"],
        },
        "footprint": {
            "readOnly": [
                {
                    "xdr": "AAAA",
                    "type": "ContractCode",
                    "contractId": "CABC",
                    "durability": "persistent",
                    "keyHash": "deadbeef",
                    "isSAC": False,
                }
            ],
            "readWrite": [
                {
                    "xdr": "BBBB",
                    "type": "ContractData",
                    "contractId": "CSAC",
                    "durability": "persistent",
                    "keyHash": "cafebabe",
                    "isSAC": True,
                    "assetInfo": {"code": "USDC", "issuer": "GISSUER"},
                }
            ],
        },
        "invocation": {
            "contractId": "CABC",
            "functionName": "transfer",
            "args": ["GFROM", "GTO", "100"],
            "argTypes": ["Address", "Address", "i128"],
            "interfaceEstimation": {
                "name": "SEP-41",
                "basis": "function name and argument types",
            },
        },
        "authEntries": [
            {
                "contractId": "CABC",
                "functionName": "transfer",
                "xdr": "AUTH_XDR",
                "authorizer": "GFROM",
                "credentialsType": "SorobanCredentialsAddress",
                "invocationTree": {
                    "type": "Contract",
                    "authorizationLevel": "payment",
                    "invocation": {
                        "contractId": "CABC",
                        "functionName": "transfer",
                        "args": ["GFROM", "GTO", "100"],
                    },
                    "subInvocations": [
                        {
                            "type": "Contract",
                            "authorizationLevel": "admin",
                            "subInvocations": [],
                        }
                    ],
                },
            }
        ],
        "signerThresholdReports": [
            {
                "invocationXdr": "INV_XDR",
                "accountId": "GFROM",
                "authorizationLevel": "payment",
                "signers": [{"publicKey": "GFROM", "weight": 2}],
                "thresholdRequired": 2,
                "totalWeight": 2,
                "isSufficient": True,
            }
        ],
        "operations": [
            {
                "success": True,
                "type": "invokeHostFunction",
                "resourceFee": "1500",
            }
        ],
        "accepted": True,
        "jobId": "job-123",
        "status": "pending",
    }

    result = SimulationResult.model_validate(payload)

    assert result.upgraded_from_v0 is True
    assert result.fee_bump is True
    assert result.type == "invokeHostFunction"
    assert result.code == "OK"
    assert result.diagnostic_events == ["diag-1", "diag-2"]
    assert result.accepted is True
    assert result.job_id == "job-123"
    assert result.status == "pending"

    assert isinstance(result.raw_footprint, FootprintInput)
    assert result.raw_footprint.read_only == ["AAAA"]
    assert result.raw_footprint.read_write == ["BBBB"]

    assert result.footprint is not None
    ro_entry = result.footprint.read_only[0]
    rw_entry = result.footprint.read_write[0]
    assert isinstance(ro_entry, FootprintEntry)
    assert ro_entry.durability == "persistent"
    assert ro_entry.key_hash == "deadbeef"
    assert ro_entry.is_sac is False
    assert rw_entry.is_sac is True
    assert rw_entry.asset_info is not None
    assert rw_entry.asset_info.code == "USDC"

    assert isinstance(result.invocation, ContractInvocation)
    assert result.invocation.interface_estimation is not None
    assert result.invocation.interface_estimation.name == "SEP-41"

    assert result.auth_entries is not None
    auth = result.auth_entries[0]
    assert isinstance(auth, AuthEntry)
    assert isinstance(auth.invocation_tree, AuthorizationInvocation)
    assert auth.invocation_tree.authorization_level == "payment"
    assert len(auth.invocation_tree.sub_invocations) == 1
    assert auth.invocation_tree.sub_invocations[0].authorization_level == "admin"

    assert result.signer_threshold_reports is not None
    report = result.signer_threshold_reports[0]
    assert isinstance(report, SignerThresholdReport)
    assert isinstance(report.signers[0], SignerWeight)
    assert report.signers[0].weight == 2
    assert report.is_sufficient is True

    assert result.operations is not None
    assert len(result.operations) == 1
    assert result.operations[0].resource_fee == "1500"

    dumped = result.model_dump(by_alias=True, exclude_none=True)
    revalidated = SimulationResult.model_validate(dumped)
    assert revalidated == result

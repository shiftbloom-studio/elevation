"""Read a bounded private R2 range for the Worker deployment check."""

from contextlib import closing
import os
import re
import sys

from botocore.config import Config
from botocore.exceptions import (
    BotoCoreError, ClientError, ConnectionClosedError, ConnectTimeoutError, ReadTimeoutError, ResponseStreamingError,
)
from botocore.session import Session

from r2_release import MANIFEST_MAX_BYTES, ReleaseError
from transfer_glo30_archive import BUCKET


def main():
    operation, key, *range_arguments = sys.argv[1:]
    client = Session().create_client(
        "s3", region_name="auto", endpoint_url=os.environ["ELEVATION_R2_ENDPOINT"],
        aws_access_key_id=os.environ["ELEVATION_R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["ELEVATION_R2_SECRET_ACCESS_KEY"],
        config=Config(
            connect_timeout=7, read_timeout=8, retries={"mode": "standard", "total_max_attempts": 3},
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required", response_checksum_validation="when_required",
        ),
    )
    if operation == "stat":
        print(client.head_object(Bucket=BUCKET, Key=key)["ContentLength"])
        return

    start, count, size = map(int, range_arguments[:3])
    etag = range_arguments[3] if len(range_arguments) == 4 else None
    limit = 1_200_000 if etag else MANIFEST_MAX_BYTES
    if (operation != "range" or len(range_arguments) not in (3, 4)
            or not 1 <= count <= limit or not 0 <= start <= size - count
            or (etag and not re.fullmatch(r'"[a-f0-9]{32}(?:-[1-9]\d*)?"', etag))):
        raise ReleaseError("Invalid smoke-test range.")
    interval = f"{start}-{start + count - 1}"
    condition = {"IfMatch": etag} if etag else {}
    result = client.get_object(Bucket=BUCKET, Key=key, Range=f"bytes={interval}", **condition)
    with closing(result["Body"]) as body:
        if (result.get("ContentRange") != f"bytes {interval}/{size}" or result["ContentLength"] != count
                or (etag and result.get("ETag") != etag)):
            raise ReleaseError("Unexpected R2 range response.")
        data = body.read(count + 1)
    if len(data) != count:
        raise ReleaseError("Incomplete R2 range response.")
    sys.stdout.buffer.write(data)


def cli():
    try:
        main()
    except (ConnectionClosedError, ConnectTimeoutError, ReadTimeoutError, ResponseStreamingError) as error:
        print(f"R2 request failed with {type(error).__name__}.", file=sys.stderr)
        return os.EX_TEMPFAIL
    except ClientError as error:
        print(f"R2 {error.operation_name} returned HTTP {error.response['ResponseMetadata']['HTTPStatusCode']}.", file=sys.stderr)
    except (BotoCoreError, OSError) as error:
        print(f"R2 request failed with {type(error).__name__}.", file=sys.stderr)
    except ReleaseError as error:
        print(str(error), file=sys.stderr)
    else:
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(cli())

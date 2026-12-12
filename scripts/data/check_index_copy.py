"""Verify the R2 copy conditions on one small private staging object outside every runtime release."""
import hashlib
from botocore.exceptions import ClientError
from botocore.session import Session
from r2_objects import r2_client
from regional_index import INDEX_KEY, read_json
from stage_regional_index import SINGLE_PART_ETAG, add_copy_condition, copy_index
from transfer_glo30_archive import BUCKET

def expect_precondition(operation):
    try:
        operation()
    except ClientError as error:
        assert error.response["ResponseMetadata"]["HTTPStatusCode"] == 412
    else:
        raise ValueError("R2 accepted a copy despite its unsatisfied condition.")

def main():
    client = r2_client(Session())
    previous = 'mapterhorn-regional-v30'
    root = previous + '/index/'
    page = client.list_objects_v2(Bucket=BUCKET, Prefix=root, MaxKeys=1000)
    candidates = [(o["Size"], o["Key"][len(root):], o["ETag"]) for o in page["Contents"]
                  if 0 < o["Size"] <= 1024 and INDEX_KEY.fullmatch(o["Key"][len(root):]) and SINGLE_PART_ETAG.fullmatch(o["ETag"])]
    size, suffix, etag = min(candidates)
    old = root + suffix
    index = read_json(client, old)
    assert 'children' in index or index.get('rasters')
    namespace = "recovery-index-copy-v1/" + hashlib.sha256((old + etag).encode()).hexdigest()[:20]
    target = f"{namespace}/index/{suffix}"
    protected = r2_client(Session())
    protected.meta.events.register("before-call.s3.CopyObject", add_copy_condition)
    copy_index(protected, previous, namespace, (suffix, (etag, size)))
    args = {"Bucket": BUCKET, "Key": target, "CopySource": {"Bucket": BUCKET, "Key":old}}
    expect_precondition(lambda: protected.copy_object(**args, CopySourceIfMatch=etag))
    wrong = '"00000000000000000000000000000000"'
    assert wrong!=etag
    expect_precondition(lambda: client.copy_object(**args, CopySourceIfMatch=wrong))
    head = client.head_object(Bucket=BUCKET, Key=target)
    assert (head["ContentLength"],head["ETag"])==(size,etag) and read_json(client,target)==index
    print("R2_COPY_VERIFIED",previous,suffix,size,etag,target,flush=True)

if __name__=="__main__":
    main()

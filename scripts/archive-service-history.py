"""Archive exact stopped CCR service journals into its existing named /data volume.
No log payload is printed. The raw archives are private, compressed, immutable.
"""
import argparse, contextlib, gzip, hashlib, io, json, os, pathlib, re, shutil, subprocess, tarfile, tempfile
LIMIT = 2 * 1024**3
PREFIX = "claude-code-router"
def run(*a):
    return subprocess.check_output(a, stderr=subprocess.DEVNULL)
def rows():
    ids=run("docker","ps","-aq","--filter","name="+PREFIX).decode().split()
    return [c for c in json.loads(run("docker","inspect",*ids)) if c["Name"].lstrip("/").startswith(PREFIX)]
def mount(volume):
    v=json.loads(run("docker","volume","inspect",volume))[0]
    p=pathlib.Path(v["Mountpoint"])
    if v["Name"]!=volume or v["Driver"]!="local" or not p.is_dir() or p.is_symlink(): raise ValueError("Invalid existing target volume")
    return p
def private(p,mode):
    p.chmod(mode); os.chown(p,10001,10001)
def archive(stream,directory,stem):
    digest=hashlib.sha256(); size=0
    fd,tmp=tempfile.mkstemp(prefix=".pending-",dir=directory)
    try:
        with os.fdopen(fd,"wb") as target,gzip.GzipFile(fileobj=target,mode="wb",mtime=0) as g:
            while chunk:=stream.read(1024*1024):
                size+=len(chunk)
                if size>LIMIT: raise ValueError("Raw service journal too large; archival requires separate review")
                digest.update(chunk);g.write(chunk)
        h=digest.hexdigest(); dest=directory/(stem+"-"+h+".gz")
        with open(tmp,"rb") as f:os.fsync(f.fileno())
        with gzip.open(tmp,"rb") as f:
            if hashlib.file_digest(f,"sha256").hexdigest()!=h:raise ValueError("Compressed archive readback differs")
        if dest.exists():
            if dest.is_symlink() or not dest.is_file(): raise ValueError("Unsafe existing archive")
            with gzip.open(dest,"rb") as f:
                actual=hashlib.file_digest(f,"sha256").hexdigest()
            if actual!=h: raise ValueError("Archive content drift")
        else:
            if sum(p.stat().st_size for p in directory.iterdir() if p.is_file() and not p.name.startswith(".pending-"))+os.stat(tmp).st_size>LIMIT: raise ValueError("Archive retention ceiling reached; existing history unchanged")
            private(pathlib.Path(tmp),0o600);os.link(tmp,dest)
        return {"sha256":h,"bytes":size,"archive":dest.name}
    finally: os.unlink(tmp)
def copy_command(directory,stem,*a):
    with tempfile.TemporaryFile(dir=directory) as out:
        p=subprocess.Popen(a,stdout=out,stderr=subprocess.DEVNULL)
        if p.wait()!=0:
            raise ValueError("Unable to read exact historic journal: "+stem)
        if out.tell()>LIMIT:raise ValueError("Raw historic journal exceeds archive ceiling")
        out.seek(0)
        return archive(out,directory,stem)
def pm2_archive(p,directory,stem):
    if not p.is_dir(): return None
    files=[f for f in p.iterdir() if f.is_file() and not f.is_symlink() and f.name.endswith(".log")]
    if not files:return None
    with tempfile.TemporaryFile(dir=directory) as out:
        with tarfile.open(fileobj=out,mode="w") as tar:
            for f in sorted(files): tar.add(f,arcname=f.name,recursive=False)
        out.seek(0)
        return archive(out,directory,stem)
def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--target-volume",required=True)
    parser.add_argument("--expected-ids",required=True,nargs="+")
    a=parser.parse_args()
    actual=rows()
    if sorted(x["Id"] for x in actual)!=sorted(a.expected_ids) or any(x["State"]["Running"] for x in actual): raise ValueError("Exact CCR sources must all be stopped")
    base=mount(a.target_volume); root=base/"logs"; dest=root/"archive"
    for p in (root,dest):
        p.mkdir(mode=0o700,exist_ok=True)
        if p.is_symlink() or not p.is_dir():raise ValueError("Unsafe archive directory")
        private(p,0o700)
    result=[];done=set()
    for c in actual:
        name=c["Name"].lstrip("/")
        if not re.fullmatch(r"[a-z0-9-]+",name): raise ValueError("Unexpected source name")
        ident=c["Id"];stem=name+"-"+ident[:12]
        # Raw Docker JSON and old Nginx tar are independent operational streams.
        log=pathlib.Path(c["LogPath"])
        if c["HostConfig"]["LogConfig"]["Type"]!="json-file" or not log.is_file() or log.is_symlink():raise ValueError("Unsupported Docker log source "+name)
        with log.open("rb") as f: result.append({"source":name,"kind":"docker",**archive(f,dest,stem+"-docker-json")})
        # Existing JSON rotations are retained, if present.
        for f in sorted(log.parent.glob(log.name+".*")):
            if not f.is_file() or f.is_symlink():raise ValueError("Unexpected Docker rotated source "+name)
            with f.open("rb") as inp:result.append({"source":name,"kind":"docker-rotated",**archive(inp,dest,stem+"-"+f.name.split(".log.",1)[-1])})
        result.append({"source":name,"kind":"nginx",**copy_command(dest,stem+"-nginx","docker","cp",ident+":/var/log/nginx","-")})
        volumes=[v["Name"] for v in c["Mounts"] if v["Type"]=="volume" and v["Destination"]=="/data"]
        if len(volumes)!=1: raise ValueError("Unexpected historical data mount")
        volume=volumes[0]
        if volume not in done and volume!=a.target_volume:
            done.add(volume)
            r=pm2_archive(mount(volume)/".pm2"/"logs",dest,volume+"-pm2")
            if r:result.append({"source":volume,"kind":"pm2",**r})
    print(json.dumps({"archives":len(result),"raw_bytes":sum(x["bytes"] for x in result),"entries":result}))
if __name__=="__main__":
    try:main()
    except Exception as e:
        # No raw log data / subprocess stderr printed.
        raise SystemExit("Service journal archive failed: "+str(e))

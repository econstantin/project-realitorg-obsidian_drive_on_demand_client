#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <limits.h>
#include <sqlite3.h>
#include <sys/clonefile.h>

/* Desktop test adapter only. Paths are walked via openat(O_NOFOLLOW) from a
 * verified root descriptor. No shell, network, existing-file replacement, or
 * absolute child paths. The journal holds an OS flock until stdin closes. */
static void die(const char *message) { fprintf(stderr, "%s\n", message); exit(1); }
static int safe_segment(const char *s) { return *s && strcmp(s,".") && strcmp(s,".."); }
static int descend(int root, const char *relative, int create) {
  if (!relative || !*relative) return dup(root);
  if (*relative=='/' || strlen(relative)>=PATH_MAX) die("Unsafe relative directory");
  char path[PATH_MAX]; strcpy(path,relative); int parent=dup(root); char *save=NULL;
  for(char *part=strtok_r(path,"/",&save);part;part=strtok_r(NULL,"/",&save)) {
    if(!safe_segment(part)) die("Unsafe directory segment");
    if(create && mkdirat(parent,part,0700)==0 && fsync(parent)) die("Directory persistence failed");
    int next=openat(parent,part,O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
    if(next<0) { close(parent); return -1; }
    close(parent); parent=next;
  }
  return parent;
}
static int parent_for(int root,const char *relative,char *leaf,int create) {
  if(!relative || !*relative || *relative=='/' || strlen(relative)>=PATH_MAX) die("Unsafe relative file");
  char path[PATH_MAX]; strcpy(path,relative); char *slash=strrchr(path,'/');
  const char *name=slash?slash+1:path;
  if(!safe_segment(name)) die("Unsafe file segment");
  strcpy(leaf,name);
  if(!slash) return dup(root);
  *slash=0; return descend(root,path,create);
}
static void write_all(int fd,const void *data,size_t length) {
  const unsigned char *bytes=data;
  while(length) { ssize_t written=write(fd,bytes,length); if(written<0 && errno==EINTR)continue;
    if(written<=0)die("Write failed"); bytes+=written; length-=(size_t)written; }
}
static void copy_exact(int in,int out,size_t length) {
  unsigned char buffer[65536];
  while(length) { size_t amount=length<sizeof buffer?length:sizeof buffer;
    ssize_t got=read(in,buffer,amount); if(got<0 && errno==EINTR)continue;
    if(got<=0)die("Unexpected end of input"); write_all(out,buffer,(size_t)got); length-=(size_t)got; }
}
static void line(char *buffer,size_t capacity) {
  size_t at=0; char c;
  while(at+1<capacity) { ssize_t count=read(STDIN_FILENO,&c,1); if(count<0 && errno==EINTR)continue;
    if(count==0)exit(0); if(count<0)die("Command read failed"); if(c=='\n'){buffer[at]=0;return;} buffer[at++]=c; }
  die("Command too long");
}
static void sql(sqlite3 *db,const char *statement) {
  if(sqlite3_exec(db,statement,NULL,NULL,NULL)!=SQLITE_OK)die("Metadata transaction failed");
}
static char *input_bytes(size_t length) {
  char *value=malloc(length+1);if(!value)die("Metadata allocation failed");
  size_t at=0;
  while(at<length){ssize_t n=read(STDIN_FILENO,value+at,length-at);if(n<0&&errno==EINTR)continue;if(n<=0)die("Incomplete metadata batch");at+=(size_t)n;}
  value[length]=0;return value;
}
static int metadata_store(int root,const char *relative,const char *maximum_pages) {
  int directory=descend(root,relative,1);if(directory<0)die("Unsafe metadata directory");
  int owner=openat(directory,"owner.lock",O_RDWR|O_CREAT|O_NOFOLLOW,0600);
  if(owner<0)die("Cannot open metadata lock");
  if(flock(owner,LOCK_EX|LOCK_NB)){write_all(STDOUT_FILENO,"BUSY\n",5);return 6;}
  struct stat legacy;
  if(!fstatat(directory,"transactions.bin",&legacy,AT_SYMLINK_NOFOLLOW)&&legacy.st_size>0){write_all(STDOUT_FILENO,"LEGACY\n",7);die("Legacy ledger requires verified migration; saved state preserved");}
  /* chdir is confined to this helper process and the opened directory inode.
   * SQLITE_OPEN_NOFOLLOW protects the database leaf; the vault process never chdirs. */
  if(fchdir(directory))die("Cannot select metadata directory");
  sqlite3 *db=NULL;
  if(sqlite3_open_v2("metadata.sqlite",&db,SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE|SQLITE_OPEN_NOFOLLOW,NULL)!=SQLITE_OK)die("Cannot open metadata database");
  sqlite3_busy_timeout(db,0);
  sql(db,"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA trusted_schema=OFF;");
  sql(db,"CREATE TABLE IF NOT EXISTS records(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL CHECK(json_valid(value))) WITHOUT ROWID;");
  if(maximum_pages){char *end=NULL;unsigned long n=strtoul(maximum_pages,&end,10);if(!end||*end||!n||n>UINT_MAX)die("Invalid metadata capacity");char pragma[100];snprintf(pragma,sizeof pragma,"PRAGMA max_page_count=%lu",n);sql(db,pragma);}
  if(fsync(directory))die("Metadata directory persistence failed");
  write_all(STDOUT_FILENO,"READY\n",6);
  for(;;){
    char command[100];line(command,sizeof command);
    if(!strcmp(command,"Q")){sqlite3_close(db);write_all(STDOUT_FILENO,"OK\n",3);return 0;}
    if(!strcmp(command,"L")){
      sqlite3_stmt *rows=NULL;if(sqlite3_prepare_v2(db,"SELECT key,value FROM records ORDER BY key",-1,&rows,NULL)!=SQLITE_OK)die("Metadata query failed");
      int status;
      while((status=sqlite3_step(rows))==SQLITE_ROW){
        int key=sqlite3_column_bytes(rows,0),value=sqlite3_column_bytes(rows,1);
        char header[100];int n=snprintf(header,sizeof header,"ROW %d %d\n",key,value);write_all(STDOUT_FILENO,header,(size_t)n);
        write_all(STDOUT_FILENO,sqlite3_column_text(rows,0),(size_t)key);write_all(STDOUT_FILENO,sqlite3_column_text(rows,1),(size_t)value);
      }
      if(status!=SQLITE_DONE)die("Metadata query failed");sqlite3_finalize(rows);write_all(STDOUT_FILENO,"END\n",4);continue;
    }
    unsigned long count;char extra;
    if(sscanf(command,"B %lu%c",&count,&extra)!=1||count>1000000)die("Invalid metadata batch");
    sql(db,"BEGIN IMMEDIATE");
    for(unsigned long i=0;i<count;i++){
      line(command,sizeof command);char kind;unsigned long key_length,value_length=0;
      int fields=sscanf(command,"%c %lu %lu%c",&kind,&key_length,&value_length,&extra);
      if((kind!='P'&&kind!='D')||(kind=='P'&&fields!=3)||(kind=='D'&&fields!=2)||key_length==0||key_length>16384||value_length>1024*1024)die("Invalid metadata record");
      char *key=input_bytes((size_t)key_length),*value=kind=='P'?input_bytes((size_t)value_length):NULL;
      sqlite3_stmt *write=NULL;
      const char *statement=kind=='P'?"INSERT INTO records(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value":"DELETE FROM records WHERE key=?1";
      if(sqlite3_prepare_v2(db,statement,-1,&write,NULL)!=SQLITE_OK)die("Metadata prepare failed");
      if(sqlite3_bind_text(write,1,key,(int)key_length,SQLITE_TRANSIENT)!=SQLITE_OK
        ||(value&&sqlite3_bind_text(write,2,value,(int)value_length,SQLITE_TRANSIENT)!=SQLITE_OK)
        ||sqlite3_step(write)!=SQLITE_DONE)die("Metadata record write failed");
      sqlite3_finalize(write);free(key);free(value);write_all(STDOUT_FILENO,"STAGED\n",7);
    }
    sql(db,"COMMIT");write_all(STDOUT_FILENO,"OK\n",3);
  }
}
int main(int argc,char **argv) {
  if(argc<6)die("Usage: mode root device inode relative [staging]");
  int root=open(argv[2],O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
  struct stat identity;
  if(root<0 || fstat(root,&identity))die("Vault root unavailable");
  if((uint64_t)identity.st_dev!=strtoull(argv[3],NULL,10) || (uint64_t)identity.st_ino!=strtoull(argv[4],NULL,10))die("Vault root identity changed");
  if(!strcmp(argv[1],"sqlite-version")){puts(sqlite3_libversion());return 0;}
  if(!strcmp(argv[1],"metadata"))return metadata_store(root,argv[5],argc==7?argv[6]:NULL);
  if(!strcmp(argv[1],"directory")) {
    int directory=descend(root,argv[5],1); if(directory<0)die("Unsafe private directory");
    if(fsync(directory))die("Directory persistence failed"); close(directory); return 0;
  }
  if(!strcmp(argv[1],"unlink")) {
    char leaf[PATH_MAX]; int parent=parent_for(root,argv[5],leaf,0);
    if(parent<0){if(errno==ENOENT)return 3;die("Unsafe cleanup ancestor");}
    if(unlinkat(parent,leaf,0)){if(errno==ENOENT)return 3;die("Cleanup failed");}
    if(fsync(parent))die("Cleanup persistence failed"); return 0;
  }
  if(!strcmp(argv[1],"read")) {
    char leaf[PATH_MAX]; int parent=parent_for(root,argv[5],leaf,0);
    if(parent<0){ if(errno==ENOENT)return 3; die("Unsafe read ancestor"); }
    int file=openat(parent,leaf,O_RDONLY|O_NOFOLLOW); struct stat metadata;
    if(file<0){ if(errno==ENOENT)return 3; die("Unsafe read target"); }
    if(fstat(file,&metadata) || !S_ISREG(metadata.st_mode))return 3;
    if(argc==7){char *end=NULL;unsigned long long offset=strtoull(argv[6],&end,10);if(!end||*end||offset>(unsigned long long)metadata.st_size||lseek(file,(off_t)offset,SEEK_SET)<0)die("Invalid read offset");}
    unsigned char buffer[65536]; ssize_t count;
    while((count=read(file,buffer,sizeof buffer))!=0) { if(count<0 && errno==EINTR)continue; if(count<0)die("Read failed");write_all(STDOUT_FILENO,buffer,(size_t)count); }
    return 0;
  }
  if(!strcmp(argv[1],"publish-artifact")||!strcmp(argv[1],"snapshot")) {
    if(argc!=7)die("Missing verified artifact path");
    char target_leaf[PATH_MAX],source_leaf[PATH_MAX];
    int target_parent=parent_for(root,argv[5],target_leaf,1),source_parent=parent_for(root,argv[6],source_leaf,0);
    if(target_parent<0||source_parent<0)die("Unsafe publication ancestor");
    int source=openat(source_parent,source_leaf,O_RDONLY|O_NOFOLLOW);struct stat content;
    if(source<0||fstat(source,&content)||!S_ISREG(content.st_mode))die("Unsafe publication artifact");
    /* A hard link would make the supposedly immutable artifact change whenever
     * the user edits the vault file. An exclusive CoW clone has its own inode. */
    if(fclonefileat(source,target_parent,target_leaf,0)){if(errno==EEXIST)return 5;die("Filesystem does not support qualified artifact publication");}
    int published=openat(target_parent,target_leaf,O_RDONLY|O_NOFOLLOW);
    if(published<0||fsync(published)||fstat(published,&content))die("Published file persistence failed");close(published);
    if(fsync(target_parent))die("Artifact publication persistence failed");
    if(!strcmp(argv[1],"snapshot")){char size[100];int n=snprintf(size,sizeof size,"SIZE %llu\n",(unsigned long long)content.st_size);write_all(STDOUT_FILENO,size,(size_t)n);}return 0;
  }
  if(!strcmp(argv[1],"publish")) {
    if(argc!=7)die("Missing staging path");
    char target_leaf[PATH_MAX],stage_leaf[PATH_MAX];
    int target_parent=parent_for(root,argv[5],target_leaf,1);
    int stage_parent=parent_for(root,argv[6],stage_leaf,0);
    if(target_parent<0 || stage_parent<0)die("Unsafe publication ancestor");
    int stage=openat(stage_parent,stage_leaf,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
    if(stage<0)die("Cannot create staging artifact");
    unsigned char buffer[65536]; ssize_t count;
    while((count=read(STDIN_FILENO,buffer,sizeof buffer))!=0) {
      if(count<0 && errno==EINTR)continue; if(count<0)die("Staging input failed"); write_all(stage,buffer,(size_t)count);
    }
    if(fsync(stage))die("Staging persistence failed"); close(stage);
    int published=linkat(stage_parent,stage_leaf,target_parent,target_leaf,0); int failure=errno;
    if(!published && fsync(target_parent))die("Publication persistence failed");
    if(unlinkat(stage_parent,stage_leaf,0))die("Staging cleanup failed");
    if(published) { if(failure==EEXIST)return 5; die("Publication failed"); }
    return 0;
  }
  if(!strcmp(argv[1],"journal")) {
    int directory=descend(root,argv[5],1); if(directory<0)die("Unsafe journal directory");
    int lock=openat(directory,"owner.lock",O_RDWR|O_CREAT|O_NOFOLLOW,0600);
    if(lock<0)die("Cannot open storage lock");
    if(flock(lock,LOCK_EX|LOCK_NB)) { write_all(STDOUT_FILENO,"BUSY\n",5);return 6; }
    int journal=openat(directory,"transactions.bin",O_RDWR|O_CREAT|O_NOFOLLOW,0600);
    struct stat metadata;
    if(journal<0 || fstat(journal,&metadata) || !S_ISREG(metadata.st_mode) || fsync(directory))die("Cannot open journal");
    char response[100]; int amount=snprintf(response,sizeof response,"READY %llu\n",(unsigned long long)metadata.st_size);
    write_all(STDOUT_FILENO,response,(size_t)amount); copy_exact(journal,STDOUT_FILENO,(size_t)metadata.st_size);
    for(;;) {
      char command[100]; line(command,sizeof command); char *end=NULL;
      if(command[0]=='Q'){write_all(STDOUT_FILENO,"OK\n",3);return 0;}
      if(command[1]!=' ')die("Invalid journal command");
      unsigned long long length=strtoull(command+2,&end,10);
      if(!end || *end || (command[0]!='T' && length>1024ULL*1024*1024))die("Invalid journal command size");
      if(command[0]=='C' || command[0]=='B') {
        /* The owner lock is independent of the replaced inode. A crash before
         * rename leaves the old log; after rename it leaves a full checkpoint. */
        if(unlinkat(directory,".transactions.compact",0) && errno!=ENOENT)die("Cannot clean interrupted checkpoint");
        int checkpoint=openat(directory,".transactions.compact",O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
        if(checkpoint<0)die("Cannot create checkpoint");
        copy_exact(STDIN_FILENO,checkpoint,(size_t)length);
        if(fsync(checkpoint))die("Checkpoint persistence failed");
        if(command[0]=='B') {
          if(linkat(directory,"transactions.bin",directory,"transactions.recovery.bin",0)) {
            struct stat original,backup;
            if(errno!=EEXIST || fstat(journal,&original) || fstatat(directory,"transactions.recovery.bin",&backup,AT_SYMLINK_NOFOLLOW)
              || !S_ISREG(backup.st_mode) || original.st_dev!=backup.st_dev || original.st_ino!=backup.st_ino)die("Recovery backup already exists or failed");
          }
          if(fsync(directory))die("Backup persistence failed");
        }
        if(renameat(directory,".transactions.compact",directory,"transactions.bin") || fsync(directory))die("Checkpoint publication failed");
        close(journal); journal=checkpoint;
      } else if(command[0]=='A') {
        if(lseek(journal,0,SEEK_END)<0)die("Cannot seek journal");
        copy_exact(STDIN_FILENO,journal,(size_t)length);
      } else if(command[0]=='T') {
        if(fstat(journal,&metadata) || length>(unsigned long long)metadata.st_size || ftruncate(journal,(off_t)length))die("Cannot recover journal tail");
      } else die("Unknown journal command");
      if(fsync(journal))die("Journal persistence failed");
      write_all(STDOUT_FILENO,"OK\n",3);
    }
  }
  die("Unknown operation"); return 1;
}

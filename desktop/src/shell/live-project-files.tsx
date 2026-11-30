import { ChevronLeft, FileText, Folder, FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import type { Messages } from "../locales";
import type { LiveEngine, ProjectListing, ProjectPreview } from "./live-engine";

export function ProjectFiles({
  engine,
  t,
  root,
  choose,
  choosing,
}: {
  engine: LiveEngine;
  t: Messages;
  root: string | null;
  choose: () => void;
  choosing: boolean;
}) {
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<ProjectListing | null>(null);
  const [listingError, setListingError] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<ProjectPreview | null>(null);
  const [fileError, setFileError] = useState<"files" | "binary" | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!root) return;
    let current = true;
    void engine
      .listProject(path)
      .then((result) => {
        if (current) setListing(result);
      })
      .catch(() => {
        if (current) setListingError(true);
      });
    return () => {
      current = false;
    };
  }, [engine, path, root, revision]);

  useEffect(() => {
    if (!file) return;
    let current = true;
    void engine
      .readProject(file)
      .then((result) => {
        if (current) setLoaded(result);
      })
      .catch((error) => {
        if (current) setFileError(error === "binary_file" ? "binary" : "files");
      });
    return () => {
      current = false;
    };
  }, [engine, file]);

  function changeDirectory(next: string) {
    setPath(next);
    setListing(null);
    setListingError(false);
    openFile(null);
    setRevision((value) => value + 1);
  }

  function openFile(next: string | null) {
    if (file === next) return;
    setFile(next);
    setLoaded(null);
    setFileError(null);
  }

  return (
    <div className="studio-section-stack">
      <section className="studio-card studio-section-stack">
        <div className="studio-section-heading">
          <h2>{t.projectFolder}</h2>
          <Button variant="secondary" disabled={choosing} onClick={choose}>
            <FolderOpen size={18} aria-hidden />
            {t.chooseProject}
          </Button>
        </div>
        {root ? (
          <>
            <code>
              {root}
              {path ? ` / ${path}` : ""}
            </code>
            <p>{t.pathsNotice}</p>
          </>
        ) : (
          <p>{t.chooseProjectHint}</p>
        )}
        {root && (
          <>
            <div className="studio-examples">
              {path && (
                <Button
                  variant="quiet"
                  onClick={() =>
                    changeDirectory(path.split("/").slice(0, -1).join("/"))
                  }
                >
                  <ChevronLeft size={18} aria-hidden />
                  {t.parentProjectFolder}
                </Button>
              )}
              <Button variant="quiet" onClick={() => changeDirectory(path)}>
                {t.refreshLive}
              </Button>
            </div>
            {listingError ? (
              <p role="alert">{t.fileReadError}</p>
            ) : listing === null ? (
              <p role="status">{t.filesLoading}</p>
            ) : !listing.entries.length ? (
              <p>{t.filesEmpty}</p>
            ) : (
              <ul className="studio-file-list">
                {listing.entries.map((entry) => {
                  const target = path ? `${path}/${entry.name}` : entry.name;
                  const Icon = entry.directory ? Folder : FileText;
                  return (
                    <li key={entry.name}>
                      <Button
                        variant="quiet"
                        aria-pressed={
                          !entry.directory ? file === target : undefined
                        }
                        onClick={() =>
                          entry.directory
                            ? changeDirectory(target)
                            : openFile(target)
                        }
                      >
                        <Icon size={18} aria-hidden />
                        <code>{entry.name}</code>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
            {listing?.truncated && <p>{t.fileListLimit}</p>}
          </>
        )}
      </section>
      {file && (
        <section className="studio-card studio-section-stack studio-file-preview">
          <h2>
            {t.filePreview} · {file.split("/").pop()}
          </h2>
          {fileError ? (
            <p role="alert">
              {fileError === "binary" ? t.binaryFile : t.fileReadError}
            </p>
          ) : loaded === null ? (
            <p role="status">{t.filesLoading}</p>
          ) : (
            <>
              <pre tabIndex={0}>{loaded.text}</pre>
              {loaded.truncated && <p>{t.filePreviewLimit}</p>}
            </>
          )}
        </section>
      )}
    </div>
  );
}

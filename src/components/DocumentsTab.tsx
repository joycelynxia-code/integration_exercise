import { useState } from "react";
import {
  DOCUMENT_TYPES,
  uploadDocument,
  type DocumentType,
} from "../lib/aprilApi";
import {
  addStoredDocument,
  fileToDataUrl,
  getStoredDocuments,
  updateStoredDocument,
  type StoredDocument,
} from "../lib/documentStore";
import { DocumentsIcon } from "./Icons";

interface DocumentsTabProps {
  email: string;
}

const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  WageAndTaxStatement: "Wage and tax statement (W-2)",
  InterestIncome: "Interest income (1099-INT)",
  Other: "Other",
};

const DocumentsTab = ({ email }: DocumentsTabProps) => {
  const [documents, setDocuments] = useState<StoredDocument[]>(() =>
    getStoredDocuments(email)
  );
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [documentType, setDocumentType] = useState<DocumentType>(
    DOCUMENT_TYPES[0]
  );

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setPendingFile(file);
    setDocumentType(DOCUMENT_TYPES[0]);
  };

  const handleCancelUpload = () => {
    setPendingFile(null);
  };

  const handleConfirmUpload = async () => {
    const file = pendingFile;
    if (!file) return;
    setPendingFile(null);

    const doc: StoredDocument = {
      id: crypto.randomUUID(),
      name: file.name,
      type: file.type,
      size: file.size,
      uploadedAt: new Date().toISOString(),
      dataUrl: await fileToDataUrl(file),
      documentType,
      aprilStatus: "uploading",
    };
    setDocuments(addStoredDocument(email, doc));

    try {
      const { documentId } = await uploadDocument(file, documentType);
      setDocuments(
        updateStoredDocument(email, doc.id, {
          aprilStatus: "uploaded",
          aprilDocumentId: documentId,
        })
      );
    } catch (err) {
      console.error("Document upload failed", err);
      setDocuments(
        updateStoredDocument(email, doc.id, { aprilStatus: "error" })
      );
    }
  };

  return (
    <div className="home__documents">
      <div className="card documents__upload">
        <div className="documents__upload-copy">
          <h3>Upload a tax document</h3>
          <p>W-2s, 1099s, and other supporting documents</p>
        </div>
        <input
          type="file"
          onChange={handleFileSelected}
          className="home__file-input"
        />
      </div>

      {pendingFile && (
        <div className="card home__upload-prompt">
          <p className="home__upload-filename">{pendingFile.name}</p>
          <label className="home__upload-label" htmlFor="documentType">
            What kind of document is this?
          </label>
          <select
            id="documentType"
            className="home__upload-select"
            value={documentType}
            onChange={(e) => setDocumentType(e.target.value as DocumentType)}
          >
            {DOCUMENT_TYPES.map((type) => (
              <option key={type} value={type}>
                {DOCUMENT_TYPE_LABELS[type]}
              </option>
            ))}
          </select>
          <div className="home__upload-actions">
            <button
              type="button"
              className="landing__cta"
              onClick={handleConfirmUpload}
            >
              Upload
            </button>
            <button
              type="button"
              className="home__upload-cancel"
              onClick={handleCancelUpload}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {documents.length > 0 && (
        <ul className="card home__document-list">
          {documents.map((doc) => (
            <li key={doc.id} className="home__document-row">
              <DocumentsIcon className="home__document-icon" />
              <span className="home__document-name">
                <span>{doc.name}</span>
                <span className="home__document-type">
                  {DOCUMENT_TYPE_LABELS[doc.documentType]}
                </span>
              </span>
              <span
                className={`home__document-status home__document-status--${doc.aprilStatus}`}
              >
                {doc.aprilStatus === "uploading" && "Uploading…"}
                {doc.aprilStatus === "uploaded" && "Uploaded"}
                {doc.aprilStatus === "error" && "Failed"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default DocumentsTab;

import React, { Suspense } from "react";
import GenericAuthModal from "@/components/auth/GenericAuthModal";
import { SchwabAuthModal } from "@/components/auth/SchwabAuthModal";
import { GmailAuthModal } from "@/components/auth/GmailAuthModal";
import type { NodeConfig } from "@/nodes/manifest";

interface LayoutAuthModalProps {
  definition: any;
  authDefinition?: NodeConfig;
  showAuth: boolean;
  readOnly?: boolean;
  setShowAuth: (show: boolean) => void;
  fetchCredentials: (fieldKey: string) => void;
  userId?: string;
}

const LayoutAuthModal: React.FC<LayoutAuthModalProps> = ({
  definition,
  authDefinition,
  showAuth,
  readOnly,
  setShowAuth,
  fetchCredentials,
  userId,
}) => {
  if (readOnly || !showAuth || !authDefinition) return null;

  const refreshCredentialSelects = () => {
    (definition.fields || []).forEach((f: any) => {
      if (f.type === "select" && f.optionsSource === "credentialsApi") {
        fetchCredentials(f.key);
      }
    });
  };

  const handleClose = () => {
    setShowAuth(false);
    refreshCredentialSelects();
  };

  const handleSuccess = () => {
    setShowAuth(false);
    refreshCredentialSelects();
  };

  return (
    <Suspense fallback={<div>Loading...</div>}>
      {authDefinition.auth === "SchwabAuthModal" ? (
        <SchwabAuthModal
          isOpen={showAuth}
          onClose={handleClose}
          onSuccess={handleSuccess}
          userId={userId || ""}
        />
      ) : authDefinition.auth === "GmailAuthModal" ? (
        <GmailAuthModal
          isOpen={showAuth}
          onClose={handleClose}
          onSuccess={handleSuccess}
          userId={userId || ""}
        />
      ) : (
        <GenericAuthModal definition={authDefinition} onClose={handleClose} />
      )}
    </Suspense>
  );
};

export default LayoutAuthModal;

import { useEffect } from "react";

interface IFrameProps {
  path: string;
  onExit: () => void;
  onUserActivity: () => void;
}


const AprilIframe = ({ path, onExit, onUserActivity }: IFrameProps) => {
  useEffect(() => {
    const messageListener = (event: MessageEvent): void => {

      if (event.data && event.data.type === "exitApril") {
        onExit();
      }
      if (event.data && event.data.type === "onUserActivity") {
        onUserActivity();
      }
    };

    window.addEventListener("message", messageListener);

    return () => {
      window.removeEventListener("message", messageListener);
    };
  }, [onExit, onUserActivity]);

  return (
    <iframe
      src={path}
      title="April tax filing"
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        border: "none",
        zIndex: 1000,
      }}
    />
  );
};

export default AprilIframe;
